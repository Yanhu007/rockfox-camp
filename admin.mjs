import { execFile } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  CLAUDE_MODEL_LIMIT,
  claudeCodeSettingsPath,
  claudeExportPath,
  claudeInferenceModels,
  configureClaude,
  configureClaudeCode,
  configureClaudePath,
  configureCodex,
  configureVSCode,
  fileContentHash,
  inspectVSCodeTargetGroup,
  managedCodexCatalogPath,
  parseGatewayTarget,
  supportsVSCodeModel,
  vscodeSetupModels,
  vscodeModelsPath,
  listClientBackups,
  planClientConfiguration,
  previewClientRestore,
  restoreClientBackup,
} from './clients.mjs';
import { restartClientApp } from './clientApps.mjs';
import { CLIENT_REGISTRY, openClaudeCodeSession, openCodexCliSession, openDesktop } from './clientRegistry.mjs';
import { quitWindowsApp } from './desktopPlatform.mjs';
import { lifecycleIssue, primaryClientAction, sameDesktopState } from './admin/modules/lifecycle.js';
import { createAntigravityClients } from './antigravityClients.mjs';
import { createClientManager } from './clientManager.mjs';
import { clientKey } from './clientIdentity.mjs';
import { createAccountUsage } from './accountUsage.mjs';
import { ProxyError } from './state.mjs';
import { controlOperation, portalOperation } from './packages/contracts/operations.mjs';
import { claudeCatalogMapping, claudeCatalogSlots, claudeMapping, claudeSlots, parseClaudeMapping } from './packages/core/claude-mapping.mjs';
import { createConnectionPlans } from './packages/core/connection-plans.mjs';
import { SERVICE_LABEL, SERVICE_NAME } from './packages/bootstrap/startup.mjs';
import { isInferenceInRange, summarizeInferenceUsage } from './usage.mjs';
import {
  clearUsageHistory,
  syncAndReadUsageHistory,
  updateUsageHistorySettings,
} from './usageHistory.mjs';
import { analyzeRuntimeHealth, clientHealth, isClientInference } from './healthAnalysis.mjs';
import { catalogPageError } from './clientSync.mjs';
import { validateGithubAccount } from './githubAccounts.mjs';
import {
  GATEWAY_WIRES,
  preferredModel,
  smokeRequestSpec,
  supportsAntigravity,
  isClaudeNativeModel,
  supportsClaudeDesktop,
  supportsClaudeMapping,
  supportsClaudeMessages,
  supportsCodexResponses,
  supportsWire,
  validateSmokePayload,
  wireForEndpoint,
} from './capabilities.mjs';
import {
  GITHUB_PROVIDER_IDS,
  validateProviderAccount,
} from './providerRegistry.mjs';

const SESSION_COOKIE = 'rockfox_admin';
const SESSION_TTL = 8 * 60 * 60_000;
const MAX_ADMIN_BODY = 64 * 1024;
const MAX_RECENT_RECORDS = 750;
const MAX_USAGE_RECORDS = 10_000;
const STATIC_ASSETS = new Map([
  ['/admin', ['./admin/index.html', 'text/html; charset=utf-8']],
  ['/admin/', ['./admin/index.html', 'text/html; charset=utf-8']],
  ...['rockfox', 'camp'].map(name =>
    [`/admin/${name}.svg`, [`./admin/${name}.svg`, 'image/svg+xml; charset=utf-8']]),
  ['/admin/app.js', ['./admin/app.js', 'text/javascript; charset=utf-8']],
  ['/admin/shared/capabilities.mjs', ['./capabilities.mjs', 'text/javascript; charset=utf-8']],
  ...['format', 'models', 'accounts', 'usage', 'diagnostics', 'clients', 'clientHub', 'lifecycle'].map(name =>
    [`/admin/modules/${name}.js`, [`./admin/modules/${name}.js`, 'text/javascript; charset=utf-8']]),
  ['/admin/styles.css', ['./admin/styles.css', 'text/css; charset=utf-8']],
  ...['console', 'accounts', 'models', 'clients', 'usage'].map(name =>
    [`/admin/${name}.css`, [`./admin/${name}.css`, 'text/css; charset=utf-8']]),
]);

function safeTokenEqual(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function cookies(header) {
  const result = new Map();
  for (const part of String(header || '').split(';')) {
    const separator = part.indexOf('=');
    if (separator > 0) result.set(part.slice(0, separator).trim(), part.slice(separator + 1).trim());
  }
  return result;
}

function requestOrigin(authority) {
  return `http://${authority}`;
}

function securityHeaders(contentType) {
  return {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'self'; base-uri 'none'; connect-src 'self'; "
      + "font-src 'self'; frame-ancestors 'none'; form-action 'self'; img-src 'self' data:; "
      + "object-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'",
    'Permissions-Policy': 'camera=(), geolocation=(), microphone=()',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  };
}

function send(res, status, contentType, body, extra = {}) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { ...securityHeaders(contentType), ...extra });
  res.end(body);
}

function reply(res, status, value, extra = {}) {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(value), extra);
}

function failure(res, status, code, message, extra = {}) {
  reply(res, status, {
    type: 'error',
    error: {
      type: 'admin_error',
      code,
      message: message || code,
      ...(extra.requestId ? { requestId: extra.requestId } : {}),
      ...(extra.phase ? { phase: extra.phase } : {}),
    },
  });
}

function classifyStatusCode(code, status) {
  const normalized = String(code || '');
  if (['GATEWAY_BUSY', 'CONCURRENCY_LIMIT_EXCEEDED'].includes(normalized)) return 'local_limit';
  if (status === 429 || /HTTP_429|RATE_LIMIT/i.test(normalized)) return 'rate_limited';
  if (status === 401 || /HTTP_401|LOGIN_REQUIRED|ACCOUNT_UNAVAILABLE|TOKEN_.*401/i.test(normalized)) {
    return 'auth_failed';
  }
  if (status === 403 || /HTTP_403|NOT_AUTHORIZED|FEATURE_NOT_AUTHORIZED/i.test(normalized)) {
    return 'policy_blocked';
  }
  return 'upstream_error';
}

function throwAdmin(code, status = 400) {
  throw new ProxyError(code, status);
}

async function requestJson(req) {
  const declared = Number(req.headers['content-length']);
  if (declared > MAX_ADMIN_BODY) throwAdmin('ADMIN_REQUEST_TOO_LARGE', 413);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > MAX_ADMIN_BODY) throwAdmin('ADMIN_REQUEST_TOO_LARGE', 413);
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throwAdmin('INVALID_ADMIN_JSON');
  }
}

function percentile(values, fraction) {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
}

function metricSummary(records, active, maximumConcurrent) {
  const boundary = Date.now();
  const recentRecords = records.filter(record =>
    Number.isFinite(Date.parse(record.timestamp)) && Date.parse(record.timestamp) >= boundary - 60 * 60_000);
  const allInference = recentRecords.filter(record =>
    ['chat', 'messages', 'responses'].includes(record.action));
  const inference = allInference.filter(record => record.requestSource === 'client');
  const checks = allInference.filter(record => record.requestSource === 'admin');
  const remote = allInference.filter(record => record.requestSource === 'remote');
  const successful = inference.filter(record => record.outcome === 'success').length;
  const successfulChecks = checks.filter(record => record.outcome === 'success').length;
  const successfulRemote = remote.filter(record => record.outcome === 'success').length;
  const durations = inference.filter(record => record.outcome === 'success')
    .map(record => record.durationMs).filter(Number.isFinite);
  const errorCounts = {};
  for (const record of inference) {
    if (record.code) errorCounts[record.code] = (errorCounts[record.code] || 0) + 1;
  }
  const bucketSize = 5 * 60_000;
  const timeline = Array.from({ length: 12 }, (_, index) => {
    const start = boundary - (11 - index) * bucketSize;
    const rows = inference.filter(record => {
      const timestamp = Date.parse(record.timestamp);
      return Number.isFinite(timestamp) && timestamp >= start - bucketSize && timestamp < start + 1;
    });
    return {
      label: new Date(start).toISOString(),
      total: rows.length,
      successes: rows.filter(record => record.outcome === 'success').length,
      failures: rows.filter(record => record.outcome !== 'success').length,
    };
  });
  return {
    active,
    maximumConcurrent,
    totalRequests: inference.length,
    successfulRequests: successful,
    failedRequests: inference.length - successful,
    checkCount: checks.length,
    successfulChecks,
    failedChecks: checks.length - successfulChecks,
    remoteRequests: remote.length,
    remoteSuccessfulRequests: successfulRemote,
    remoteFailedRequests: remote.length - successfulRemote,
    successRate: inference.length >= 3
      ? Math.round(successful / inference.length * 1000) / 10
      : null,
    averageLatencyMs: durations.length
      ? Math.round(durations.reduce((total, duration) => total + duration, 0) / durations.length)
      : null,
    p95LatencyMs: percentile(durations, 0.95),
    latencySamples: durations.length,
    outcomeCounts: inference.reduce((result, record) => {
      result[record.outcome] = (result[record.outcome] || 0) + 1;
      return result;
    }, {}),
    providerCounts: inference.reduce((result, record) => {
      if (record.provider) result[record.provider] = (result[record.provider] || 0) + 1;
      return result;
    }, {}),
    topErrors: Object.entries(errorCounts)
      .sort((left, right) => right[1] - left[1])
      .slice(0, 5)
      .map(([code, count]) => ({ code, count })),
    timeline,
  };
}

function displayPath(path, home) {
  if (!path || !home) return path;
  if (path === home) return '~';
  const separator = path.includes('\\') && !path.includes('/') ? '\\' : '/';
  const prefix = home.endsWith(separator) ? home : `${home}${separator}`;
  return path.startsWith(prefix) ? `~${separator}${path.slice(prefix.length)}` : path;
}

function inspectClientEndpoint(value, url, client) {
  if (typeof value !== 'string') return null;
  try {
    const parsed = new URL(value);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return null;
    const path = parsed.pathname.replace(/\/$/, '');
    if (client === 'claude') {
      const mapping = parseClaudeMapping(path);
      if (mapping && mapping.path === path) {
        return {
          status: parsed.origin === new URL(url).origin ? 'configured' : 'different_url',
          endpoint: `${parsed.origin}${path}`,
          provider: mapping.provider,
          providerAccount: mapping.account,
          githubAccount: null,
          model: mapping.model,
          mapped: true,
          mapping,
        };
      }
    }
    const route = path.replace(/^\/(?:github|m365|providers\/[\w-]+)(?:\/accounts\/[\w.@-]+)?(?=\/|$)/, '');
    const valid = client === 'codex' ? route === '/v1'
      : client === 'claude' ? route === '/claude' || !path
        : /^(?:\/claude)?\/v1\/(?:responses|messages|chat\/completions)$/.test(route);
    if (!valid) return null;
    const endpoint = `${parsed.origin}${path}`;
    const provider = providerFromEndpoint(endpoint) || 'unified';
    const providerAccount = accountFromEndpoint(endpoint);
    if (provider === 'github' && !providerAccount) {
      return { status: 'not_configured', otherProvider: true };
    }
    return {
      status: parsed.origin === new URL(url).origin ? 'configured' : 'different_url',
      endpoint,
      provider,
      providerAccount,
      githubAccount: provider === 'github' || GITHUB_PROVIDER_IDS.includes(provider) ? providerAccount : null,
    };
  } catch {
    return null;
  }
}

function accountFromEndpoint(value) {
  try {
    const path = new URL(value).pathname;
    const scoped = /\/providers\/[^/]+\/accounts\/([^/]+)(?:\/|$)/.exec(path);
    const legacy = /\/github\/accounts\/([^/]+)(?:\/|$)/.exec(path);
    const match = scoped || legacy;
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

function providerFromEndpoint(value) {
  try {
    const path = new URL(value).pathname;
    const scoped = /^\/providers\/([^/]+)/.exec(path);
    if (scoped) return decodeURIComponent(scoped[1]);
    const legacy = /^\/(github|m365)(?:\/|$)/.exec(path);
    return legacy?.[1] || null;
  } catch {
    return null;
  }
}

function githubAccountFromEndpoint(value) {
  const id = providerFromEndpoint(value);
  return id === 'github' || (isProviderId(id) && providerDefinition(id).kind === 'github')
    ? accountFromEndpoint(value) : null;
}

async function optionalFile(path) {
  try {
    return { status: 'present', content: await readFile(path, 'utf8') };
  } catch (error) {
    if (error.code === 'ENOENT') return { status: 'missing' };
    return { status: 'error', code: `FILE_${error.code || 'UNREADABLE'}` };
  }
}

function parseCodex(text, url, key) {
  const [top, ...sections] = `\n${text}`.split(/\r?\n(?=[ \t]*\[)/);
  const selected = /^[ \t]*model_provider\s*=\s*["']([^"'\r\n]+)["']/m.exec(top)?.[1];
  const local = sections.filter(section => /^\s*\[model_providers\.copilot_local_[\w-]+\]/.test(section));
  const active = local.find(section => section.trimStart().startsWith(`[model_providers.${selected}]`));
  if (!active) return { status: local.length ? 'inactive' : 'not_configured', otherProvider: Boolean(selected) };
  const base = /^[ \t]*base_url\s*=\s*["']([^"'\r\n]+)["']/m.exec(active)?.[1];
  const info = inspectClientEndpoint(base, url, 'codex');
  if (!info) return { error: 'INVALID_CODEX_ENDPOINT' };
  if (info.status === 'not_configured') return info;
  const credential = /^[ \t]*http_headers\s*=\s*\{\s*Authorization\s*=\s*"Bearer ([^"\r\n]+)"\s*\}[ \t]*(?:#.*)?$/m.exec(active)?.[1];
  const attributed = credential === clientKey(key, 'codex');
  const valid = (attributed || credential === key)
    && /^[ \t]*wire_api[ \t]*=[ \t]*(?:"responses"|'responses')[ \t]*(?:#.*)?$/m.test(active)
    && /^[ \t]*requires_openai_auth[ \t]*=[ \t]*false[ \t]*(?:#.*)?$/m.test(active)
    && /^[ \t]*supports_websockets[ \t]*=[ \t]*false[ \t]*(?:#.*)?$/m.test(active);
  return { ...info, selected, attributed, valid,
    catalog: /^[ \t]*model_catalog_json\s*=\s*["']([^"'\r\n]+)["']/m.exec(top)?.[1]?.replaceAll('\\\\', '\\') || null,
    model: /^[ \t]*model\s*=\s*["']([^"'\r\n]+)["']/m.exec(top)?.[1] || null };
}

function parseClaude(text) {
  try {
    const metadata = JSON.parse(text);
    if (!Array.isArray(metadata.entries) || typeof metadata.appliedId !== 'string') {
      return { configured: false, error: 'INVALID_CLAUDE_CONFIG_LIBRARY' };
    }
    const localEntries = metadata.entries.filter(entry =>
      typeof entry?.name === 'string' && entry.name.startsWith('Local Copilot ('));
    const active = localEntries.find(entry => entry.id === metadata.appliedId);
    if (!active) return { status: localEntries.length ? 'inactive' : 'not_configured', otherProvider: Boolean(metadata.appliedId) };
    if (!/^[A-Za-z0-9-]{1,100}$/.test(active.id)) return { error: 'INVALID_CLAUDE_CONFIG_LIBRARY' };
    return { profile: active.name, activeId: active.id };
  } catch {
    return { configured: false, error: 'INVALID_CLAUDE_CONFIG_LIBRARY' };
  }

}

async function matchesProtectedClaudeProfile(profile, target, directory, dedicatedKey) {
  const value = profile.inferenceGatewayApiKey;
  if (!directory || target.status !== 'configured' || typeof value !== 'string'
    || !/^__sealed__:v1:[A-Za-z0-9+/]+={0,2}$/.test(value)
    || (value.length - '__sealed__:v1:'.length) % 4 !== 0) return false;
  // Desktop seals the key on first use. Check the private export for configuration
  // continuity, never decrypt the seal or use it to attribute a request.
  const file = await optionalFile(claudeExportPath(directory, target.provider, target.providerAccount));
  if (file.status === 'error') throw new ProxyError(file.code, 500);
  if (file.status !== 'present') return false;
  const saved = JSON.parse(file.content);
  return safeTokenEqual(saved.inferenceGatewayApiKey, dedicatedKey)
    && saved.inferenceGatewayBaseUrl === profile.inferenceGatewayBaseUrl
    && saved.inferenceProvider === profile.inferenceProvider
    && saved.inferenceGatewayAuthScheme === profile.inferenceGatewayAuthScheme
    && saved.modelDiscoveryEnabled === profile.modelDiscoveryEnabled
    && saved.toolSearchEnabled === profile.toolSearchEnabled
    && JSON.stringify(saved.inferenceModels) === JSON.stringify(profile.inferenceModels);
}

function parseVSCode(text, url) {
  try {
    const groups = JSON.parse(text);
    if (!Array.isArray(groups)) return { error: 'INVALID_VSCODE_CONFIG' };
    let other;
    const bindings = [];
    for (const group of groups) {
      if (group?.vendor !== 'customendpoint' || !Array.isArray(group.models)) continue;
      for (const model of group.models) {
        const info = inspectClientEndpoint(model?.url, url, 'vscode');
        if (!info || info.status === 'not_configured') continue;
        if (info.status === 'configured') {
          const target = parseGatewayTarget(info.endpoint, url);
          const wire = target && wireForEndpoint(target.endpoint);
          if (!wire || typeof model.id !== 'string' || !model.id.trim()) continue;
          const apiType = model.apiType ?? group.apiType;
          if (apiType && apiType !== wire && !(wire === 'chat' && apiType === 'chat-completions')) continue;
          bindings.push({ ...info, id: model.id, target });
          continue;
        }
        if (['127.0.0.1', 'localhost', '[::1]'].includes(new URL(info.endpoint).hostname)) other ||= info;
      }
    }
    return bindings.length ? { ...bindings[0], bindings } : other || { status: 'not_configured' };
  } catch {
    return { error: 'INVALID_VSCODE_CONFIG' };
  }
}

function parseM365Account(file) {
  if (file.status === 'missing') return { configured: false, error: null };
  if (file.status === 'error') return { configured: false, error: file.code };
  try {
    const account = JSON.parse(file.content);
    if (typeof account?.nativeAccountId !== 'string' || !account.nativeAccountId
      || typeof account?.homeAccountId !== 'string' || !account.homeAccountId) {
      return { configured: false, error: 'INVALID_M365_ACCOUNT' };
    }
    return { configured: true, error: null };
  } catch {
    return { configured: false, error: 'INVALID_M365_ACCOUNT' };
  }
}

function parseClaudeCode(text, url, key) {
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { error: 'INVALID_CLAUDE_CODE_SETTINGS' };
    }
    const envObj = parsed.env;
    if (envObj !== undefined && (!envObj || typeof envObj !== 'object' || Array.isArray(envObj))) {
      return { error: 'INVALID_CLAUDE_CODE_SETTINGS' };
    }
    const baseUrl = envObj?.ANTHROPIC_BASE_URL;
    if (!baseUrl) {
      return {
        status: 'not_configured',
        otherProvider: Boolean(envObj?.ANTHROPIC_API_KEY),
      };
    }
    const endpoint = inspectClientEndpoint(baseUrl, url, 'claude');
    if (!endpoint) return { status: 'different_url', endpoint: String(baseUrl) };
    const dedicatedKey = clientKey(key, 'claude-code');
    const token = typeof envObj.ANTHROPIC_AUTH_TOKEN === 'string' ? envObj.ANTHROPIC_AUTH_TOKEN : '';
    const attributed = safeTokenEqual(token, dedicatedKey);
    const valid = (attributed || safeTokenEqual(token, key)) && !envObj.ANTHROPIC_API_KEY;
    const model = typeof envObj.ANTHROPIC_MODEL === 'string' && envObj.ANTHROPIC_MODEL ? envObj.ANTHROPIC_MODEL : null;
    return {
      ...endpoint,
      model,
      attributed,
      valid,
      otherProvider: Boolean(envObj.ANTHROPIC_API_KEY),
    };
  } catch {
    return { error: 'INVALID_CLAUDE_CODE_SETTINGS' };
  }
}

async function inspectClients({ directory, home, platform, env, url, m365Supported, key }) {
  const codexPath = join(home, '.codex', 'config.toml');
  const claudePath = join(configureClaudePath(home, platform, env), '_meta.json');
  const claudeCodePath = claudeCodeSettingsPath(home);
  const vscodePath = vscodeModelsPath(home, platform, env);
  const [codexFile, claudeFile, claudeCodeFile, vscodeFile, m365AccountFile] = await Promise.all([
    optionalFile(codexPath),
    optionalFile(claudePath),
    optionalFile(claudeCodePath),
    optionalFile(vscodePath),
    directory && m365Supported
      ? optionalFile(join(directory, 'm365-account.json'))
      : Promise.resolve({ status: 'missing' }),
  ]);
  const inspect = (file, parse) => file.status === 'present'
    ? parse(file.content, url)
    : { status: 'not_configured', error: file.code };
  const codex = inspect(codexFile, text => parseCodex(text, url, key));
  const claude = inspect(claudeFile, parseClaude);
  const claudeCode = inspect(claudeCodeFile, text => parseClaudeCode(text, url, key));
  const vscode = inspect(vscodeFile, parseVSCode);
  if (claude.activeId) {
    const profile = await optionalFile(join(claudePath, '..', `${claude.activeId}.json`));
    if (profile.status === 'present') {
      try {
        const parsed = JSON.parse(profile.content);
        Object.assign(claude, inspectClientEndpoint(parsed.inferenceGatewayBaseUrl, url, 'claude')
          || { error: 'INVALID_CLAUDE_PROFILE' });
        const dedicatedKey = clientKey(key, 'claude', claude.mapping?.path || '');
        claude.credentialProtected = await matchesProtectedClaudeProfile(parsed, claude, directory, dedicatedKey);
        claude.attributed = claude.credentialProtected ? null : safeTokenEqual(parsed.inferenceGatewayApiKey, dedicatedKey);
        if (claude.mapped) {
          if (claude.mapping.mode === 'catalog') {
            const slotsValid = Array.isArray(parsed.inferenceModels) && parsed.inferenceModels.length > 0
              && parsed.inferenceModels.length <= CLAUDE_MODEL_LIMIT
              && parsed.inferenceModels.every(item => item && typeof item.name === 'string' && item.name);
            if (slotsValid) claude.modelIds = parsed.inferenceModels;
            claude.valid = (claude.attributed || claude.credentialProtected)
              && parsed.inferenceProvider === 'gateway' && parsed.inferenceGatewayAuthScheme === 'bearer'
              && parsed.modelDiscoveryEnabled === false && parsed.toolSearchEnabled === false && slotsValid;
          } else {
            const expectedSlots = claudeSlots(claude.mapping.raw);
            const slotsMatch = JSON.stringify(parsed.inferenceModels) === JSON.stringify(expectedSlots);
            if (slotsMatch) claude.modelIds = parsed.inferenceModels;
            claude.valid = (claude.attributed || claude.credentialProtected)
              && parsed.inferenceProvider === 'gateway' && parsed.inferenceGatewayAuthScheme === 'bearer'
              && parsed.modelDiscoveryEnabled === false && parsed.toolSearchEnabled === false && slotsMatch;
          }
        } else {
          const explicit = Array.isArray(parsed.inferenceModels) && parsed.inferenceModels.length > 0
            && parsed.inferenceModels.length <= CLAUDE_MODEL_LIMIT && parsed.inferenceModels.every(id => typeof id === 'string' && id);
          if (explicit) claude.modelIds = parsed.inferenceModels;
          claude.valid = (claude.attributed || claude.credentialProtected || safeTokenEqual(parsed.inferenceGatewayApiKey, key))
            && parsed.inferenceProvider === 'gateway' && parsed.inferenceGatewayAuthScheme === 'bearer'
            && (explicit ? parsed.modelDiscoveryEnabled === false
              : parsed.inferenceModels == null && parsed.modelDiscoveryEnabled === true);
        }
      } catch (error) {
        claude.error = error instanceof ProxyError ? error.code : 'INVALID_CLAUDE_PROFILE';
      }
    } else if (profile.status === 'error') {
      claude.error = profile.code;
    } else {
      claude.error = 'CLAUDE_PROFILE_MISSING';
    }
  }
  const summary = info => ({
    status: info.error ? 'error' : info.status,
    attributed: info.attributed,
    configurationIssue: info.valid === false ? 'CLIENT_CONFIGURATION_INVALID' : null,
    conflict: Boolean(info.otherProvider || info.status === 'different_url'),
    provider: info.provider || null,
    githubAccount: info.githubAccount || null,
    providerAccount: info.providerAccount || null,
    endpoint: info.endpoint || null,
    error: info.error || null,
  });
  const m365Account = parseM365Account(m365AccountFile);
  const managedCatalog = managedCodexCatalogPath(home, codex.selected, codex.catalog);
  const clients = [
    {
      id: 'codex',
      name: 'ChatGPT / Codex',
      ...summary(codex),
      model: codex.model || null,
      catalogSync: codex.status === 'configured' ? (managedCatalog ? 'managed' : 'manual') : null,
      path: displayPath(codexPath, home),
      actions: ['configure', 'preview'],
    },
    {
      id: 'claude',
      name: 'Claude Desktop',
      ...summary(claude),
      ...(claude.credentialProtected && { credentialProtected: true }),
      ...(claude.mapped && {
        mapped: true,
        ...(claude.mapping.mode === 'catalog' ? { mappedCatalog: true } : { mappedModel: claude.mapping.raw }),
      }),
      model: claude.model || null,
      profile: claude.profile || null,
      path: displayPath(claudePath, home),
      actions: ['configure', 'preview'],
    },
    {
      id: 'claude-code',
      name: 'Claude Code',
      ...summary(claudeCode),
      model: claudeCode.model || null,
      path: displayPath(claudeCodePath, home),
      actions: ['configure', 'preview'],
    },
    {
      id: 'vscode',
      name: 'VS Code Copilot',
      ...summary(vscode),
      path: displayPath(vscodePath, home),
      actions: ['guide', 'preview'],
    },
  ];
  return {
    clients,
    claudeModelIds: claude.modelIds ?? null,
    vscodeBindings: vscode.bindings || [],
    restartSettings: {
      codex: [codex.selected, codex.endpoint, codex.model, codex.attributed, codex.valid, codex.catalog],
      claude: [claude.activeId, claude.endpoint, claude.credentialProtected || claude.attributed, claude.valid, claude.modelIds],
    },
    managedCatalog,
    m365AccountConfigured: m365Account.configured,
    m365AccountError: m365Account.error,
  };
}

const diagnosticFields = [
  'timestamp', 'id', 'source', 'requestSource', 'remoteKeyId', 'publicModel', 'action', 'provider', 'outcome', 'phase', 'code', 'status',
  'clientId', 'clientSlot', 'durationMs', 'bytes', 'model', 'wire', 'stream', 'providerAccount', 'githubAccount',
  'upstreamWire', 'webSearchDisabled', 'finishReason', 'streamDone', 'streamTail', 'streamIssue',
  'firstTokenMs', 'modelCount', 'cacheTtlAdaptations', 'reason', 'upstreamCode', 'rejectedToolType', 'restartRequired', 'target',
];

function diagnosticRecord(record) {
  const result = {};
  for (const key of diagnosticFields) {
    if (['string', 'boolean', 'number'].includes(typeof record[key])) result[key] = record[key];
  }
  if (record.usage) {
    result.usage = {};
    for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'cachedTokens', 'cacheWriteTokens', 'reasoningTokens']) {
      if (Number.isFinite(record.usage[key])) result.usage[key] = record.usage[key];
    }
  }
  for (const key of ['parameters', 'clients', 'omittedOptions']) {
    if (Array.isArray(record[key])) result[key] = record[key].filter(value => typeof value === 'string');
  }
  return result;
}

async function readAuditRecords(directory, limit) {
  if (!directory) {
    return { records: [], ids: new Set(), malformed: 0, source: 'memory' };
  }
  const records = [];
  let malformed = 0;
  for (const name of ['gateway.log.1', 'gateway.log']) {
    const source = join(directory, name);
    let text;
    try {
      text = await readFile(source, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (record && typeof record === 'object' && !Array.isArray(record)) records.push(record);
        else malformed++;
      } catch {
        malformed++;
      }
    }
  }
  records.sort((left, right) => String(left.timestamp).localeCompare(String(right.timestamp)));
  // Overlapping rotated logs may contain the same terminal. Keep the newest
  // occurrence before applying the window; events without IDs are independent.
  const seen = new Set();
  const unique = records.reverse().filter(record => {
    if (!record.id) return true;
    if (seen.has(record.id)) return false;
    seen.add(record.id);
    return true;
  }).reverse();
  return {
    records: limit === undefined ? unique : unique.slice(-limit),
    ids: seen,
    malformed,
    source: 'audit',
  };
}

export function isAdminRequest(url) {
  const path = String(url || '').split('?', 1)[0];
  return path === '/admin' || path.startsWith('/admin/');
}

export function createAdminConsole({
  key,
  providers,
  directory,
  home = homedir(),
  platform = process.platform,
  env = process.env,
  maximum = 32 * 1024 * 1024,
  timeoutMs = 10 * 60_000,
  maximumConcurrent = 8,
  accountUsage: suppliedAccountUsage,
  antigravityLauncher,
  clientHubOptions,
  system,
  remoteManager,
  development = false,
}) {
  const sessionCookie = development ? `${SESSION_COOKIE}_dev` : SESSION_COOKIE;
  const hub = createClientManager({ ...clientHubOptions, directory, home, platform, env });
  const startedAt = new Date().toISOString();
  const sessions = new Map();
  const providerChecks = new Map();
  const modelCache = new Map();
  const records = [];
  const accountCache = new Map();
  const recordIds = new Set();
  const restarts = new Map();
  let authorizationRequired = false;
  let historyLoaded = false;
  const systemSupported = platform === 'win32' || platform === 'darwin';
  let changingStartup = false;
  async function loginStartup() {
    if (development) return { status: 'disabled', canChange: false, issue: 'DEV_OPERATION_DISABLED' };
    if (!systemSupported) return { status: 'unsupported', canChange: false };
    if (!system) return { status: 'unknown', canChange: false, issue: 'STANDALONE_RUNTIME_REQUIRED' };
    try {
      const startup = await system.readStartup();
      if (!['managed', 'none'].includes(startup.kind) || typeof startup.enabled !== 'boolean') {
        return { status: 'unknown', canChange: false, issue: 'STARTUP_UNVERIFIED' };
      }
      const canChange = system.managed && startup.managed;
      return { status: startup.enabled ? 'enabled' : 'disabled', canChange,
        ...(!canChange && { issue: 'RUNTIME_NOT_CONFIGURED' }) };
    } catch (error) {
      if (!(error instanceof ProxyError)) throw error;
      return { status: 'unknown', canChange: false, issue: error.code };
    }
  }
  const accountUsage = suppliedAccountUsage || createAccountUsage({
    tokenProvider: (signal, account, providerId) =>
      providers.githubToken(signal, account, providerId),
  });

  const supported = provider => !providers.isSupported || providers.isSupported(provider);
  const definitions = typeof providers.providerDefinitions === 'function'
    ? providers.providerDefinitions()
    : [
      {
        id: 'github',
        name: 'GitHub Copilot',
        shortName: 'GitHub Copilot',
        kind: 'github',
        host: 'github.com',
      },
      {
        id: 'm365',
        name: 'Microsoft 365 Copilot',
        shortName: 'Microsoft 365',
        kind: 'm365',
        host: null,
      },
    ];
  const definitionById = new Map(definitions.map(provider => [provider.id, provider]));
  const validProvider = provider => provider === 'unified' || definitionById.has(provider);

  const accountState = async (provider, signal, force = false) => {
    if (typeof providers.providerAccountList === 'function') {
      return providers.providerAccountList(provider, signal, force);
    }
    if (provider === 'github' && typeof providers.githubAccountList === 'function') {
      const accounts = await providers.githubAccountList(signal, force);
      return {
        ...definitionById.get(provider),
        providerId: provider,
        ...accounts,
        unassignedAccounts: [],
      };
    }
    return {
      ...definitionById.get(provider),
      providerId: provider,
      activeAccount: null,
      defaultAccount: null,
      accounts: [],
      unassignedAccounts: [],
      error: provider === 'm365' ? 'M365_LOGIN_REQUIRED'
        : provider === 'agnes' ? 'AGNES_LOGIN_REQUIRED' : 'GITHUB_LOGIN_REQUIRED',
    };
  };

  const accountStates = async (signal, force = false) => {
    if (typeof providers.providerAccountLists === 'function') {
      return providers.providerAccountLists(signal, force);
    }
    return Promise.all(definitions.map(async provider => {
      if (!supported(provider.id)) {
        return {
          ...provider,
          providerId: provider.id,
          activeAccount: null,
          defaultAccount: null,
          accounts: [],
          unassignedAccounts: [],
          supported: false,
          error: 'M365_PROVIDER_DISABLED',
        };
      }
      return { ...await accountState(provider.id, signal, force), supported: true };
    }));
  };

  const cachedAccountCall = async (key, ttl, load, force = false) => {
    const current = accountCache.get(key);
    if (!force && current?.value && current.expiresAt > Date.now()) return current.value;
    if (!force && current?.pending) return current.pending;
    const previous = current;
    const pending = load().then(value => {
      accountCache.set(key, { value, expiresAt: Date.now() + ttl });
      return value;
    }, error => {
      if (accountCache.get(key)?.pending === pending) {
        if (previous?.value) accountCache.set(key, previous);
        else accountCache.delete(key);
      }
      throw error;
    });
    accountCache.set(key, { ...previous, pending });
    return pending;
  };

  const remember = record => {
    if (record.id && recordIds.has(record.id)) return;
    const terminal = { timestamp: new Date().toISOString(), ...record };
    if (terminal.id) recordIds.add(terminal.id);
    records.push(terminal);
    if (records.length > MAX_RECENT_RECORDS) {
      const removed = records.splice(0, records.length - MAX_RECENT_RECORDS);
      for (const record of removed) if (record.id) recordIds.delete(record.id);
    }
    if (record.provider && record.action === 'models') {
      const previous = providerChecks.get(record.provider);
      const prevTime = Date.parse(previous?.lastAttemptAt || previous?.checkedAt || '');
      const nextTime = Date.parse(terminal.timestamp);
      const keepStale = Boolean(previous?.stale && record.outcome === 'success'
        && (!Number.isFinite(prevTime) || !Number.isFinite(nextTime) || nextTime <= prevTime + 5_000));
      if (!keepStale && (!previous || !Number.isFinite(prevTime) || prevTime <= nextTime)) {
        providerChecks.set(record.provider, {
          status: record.outcome === 'success' ? 'connected' : 'error',
          checkedAt: record.outcome === 'success' ? terminal.timestamp : previous?.checkedAt || terminal.timestamp,
          lastSuccessAt: record.outcome === 'success' ? terminal.timestamp : previous?.lastSuccessAt || null,
          lastAttemptAt: terminal.timestamp,
          modelCount: record.modelCount ?? previous?.modelCount ?? null,
          error: record.outcome === 'success' ? null : record.code || 'PROVIDER_CHECK_FAILED',
          statusCode: record.status ?? null,
          stale: false,
        });
      }
    }
  };

  const hydrateHistory = async () => {
    if (historyLoaded || !directory) {
      historyLoaded = true;
      return;
    }
    const persisted = await readAuditRecords(directory, MAX_RECENT_RECORDS);
    for (const record of persisted.records) remember(record);
    records.sort((left, right) => String(left.timestamp).localeCompare(String(right.timestamp)));
    historyLoaded = true;
  };

  const mergedAudit = async limit => {
    const { records: disk, ids, malformed, source } = await readAuditRecords(directory, limit);
    // Exclude IDs from the entire log, not just the window, to preserve append order on timestamp ties.
    const pending = records.filter(record => record.id && !ids.has(record.id));
    if (pending.length) {
      disk.push(...pending);
      disk.sort((left, right) => String(left.timestamp).localeCompare(String(right.timestamp)));
    }
    return { records: disk, malformed, source };
  };

  const usageRecords = async () => {
    const { records: all, malformed } = await mergedAudit();
    const limited = all.slice(-MAX_USAGE_RECORDS);
    return {
      records: limited,
      windowFor(matches) {
        // The oldest retained timestamp cannot distinguish a gap from an omitted call.
        let omittedRequests = 0;
        for (let i = 0; i < all.length - limited.length; i++) {
          if (matches(all[i])) omittedRequests++;
        }
        return {
          limit: MAX_USAGE_RECORDS,
          loadedRecords: limited.length,
          totalAvailable: all.length,
          truncated: all.length > limited.length,
          omittedRequests,
          malformed,
          earliestRecordAt: limited[0]?.timestamp || null,
          latestRecordAt: limited.at(-1)?.timestamp || null,
        };
      },
    };
  };

  const pruneSessions = () => {
    const now = Date.now();
    for (const [token, expiresAt] of sessions) {
      if (expiresAt <= now) sessions.delete(token);
    }
  };

  const validSession = req => {
    pruneSessions();
    const token = cookies(req.headers.cookie).get(sessionCookie);
    for (const [candidate, expiresAt] of sessions) {
      if (expiresAt > Date.now() && safeTokenEqual(token, candidate)) return true;
    }
    return false;
  };

  const issueSession = res => {
    pruneSessions();
    const token = randomBytes(32).toString('base64url');
    sessions.set(token, Date.now() + SESSION_TTL);
    if (sessions.size > 8) {
      const oldest = sessions.keys().next().value;
      sessions.delete(oldest);
    }
    res.setHeader('Set-Cookie', `${sessionCookie}=${token}; HttpOnly; SameSite=Strict; `
      + `Path=/admin; Max-Age=${SESSION_TTL / 1000}`);
  };

  const providerSummary = (id, inspection, accounts) => {
    const check = providerChecks.get(id);
    const available = supported(id);
    const definition = definitionById.get(id) || { id, name: id, shortName: id, kind: 'github' };
    const usesApiKey = definition.kind === 'api-key';
    const providerAccounts = accounts?.accounts || [];
    const snapshots = providers.catalogSnapshot?.() || {};
    const summarizedAccounts = providerAccounts.map(account => {
      const name = account.login || account.id;
      const snapshot = snapshots[`${id}:${String(name || '').toLowerCase()}`];
      const matches = record => record.provider === id
        && (record.providerAccount || record.githubAccount) === name
        && (!account.configuredAt
          || Date.parse(record.timestamp) - (record.durationMs || 0) >= Date.parse(account.configuredAt))
        && (!account.verifiedAt || record.timestamp >= account.verifiedAt);
      const auditCatalog = records.findLast(record => matches(record) && record.action === 'models');
      const snapshotTime = Date.parse(snapshot?.lastAttemptAt || snapshot?.checkedAt || '');
      const auditTime = Date.parse(auditCatalog?.timestamp || '');
      // Never let a cache-hit 200 /v1/models audit record mask a fresher/active upstream snapshot error.
      const useSnapshot = Boolean(snapshot) && (
        !auditCatalog
        || Boolean(snapshot.error && auditCatalog.outcome === 'success')
        || (Number.isFinite(snapshotTime) && (!Number.isFinite(auditTime) || snapshotTime >= auditTime))
      );
      const catalog = useSnapshot
        ? {
          checkedAt: snapshot.lastSuccessAt ?? (snapshot.error ? null : snapshot.checkedAt ?? null),
          lastSuccessAt: snapshot.lastSuccessAt ?? (snapshot.error ? null : snapshot.checkedAt ?? null),
          lastAttemptAt: snapshot.lastAttemptAt || snapshot.checkedAt || null,
          modelCount: snapshot.modelCount ?? null,
          error: snapshot.error || null,
          status: snapshot.status ?? null,
          stale: Boolean(snapshot.stale),
          state: snapshot.error
            ? (snapshot.stale ? 'stale' : classifyStatusCode(snapshot.error, snapshot.status))
            : 'fresh',
        }
        : auditCatalog && {
          checkedAt: auditCatalog.timestamp,
          lastSuccessAt: auditCatalog.outcome === 'success' ? auditCatalog.timestamp : null,
          lastAttemptAt: auditCatalog.timestamp,
          modelCount: auditCatalog.modelCount ?? null,
          error: auditCatalog.outcome === 'success' ? null : auditCatalog.code || 'PROVIDER_CHECK_FAILED',
          status: auditCatalog.status ?? null,
          stale: false,
          state: auditCatalog.outcome === 'success'
            ? 'fresh'
            : classifyStatusCode(auditCatalog.code, auditCatalog.status),
        };
      const lastInference = records.findLast(record => matches(record)
        && ['messages', 'responses', 'chat'].includes(record.action));
      const inference = lastInference && {
        requestId: lastInference.id || null,
        requestSource: lastInference.requestSource || null,
        phase: lastInference.phase || null,
        checkedAt: lastInference.timestamp,
        outcome: lastInference.outcome,
        error: lastInference.code || null,
        status: lastInference.status ?? null,
        category: lastInference.outcome === 'success'
          ? 'ok'
          : classifyStatusCode(lastInference.code, lastInference.status),
      };
      const authState = account.state === 'success' || !account.state
        ? 'ready'
        : account.state === 'missing' ? 'missing' : 'error';
      const auth = {
        state: authState,
        detail: usesApiKey ? 'configured' : account.state || 'success',
        error: authState === 'ready' ? null : (account.error || account.state),
      };
      const connected = usesApiKey ? inference?.outcome === 'success' : catalog?.modelCount != null;
      const overallState = auth.state !== 'ready'
        ? 'auth_error'
        : inference?.category === 'rate_limited' || catalog?.state === 'rate_limited'
          ? 'rate_limited'
          : catalog?.state === 'policy_blocked' || inference?.category === 'policy_blocked'
            ? 'policy_blocked'
            : catalog?.state === 'auth_failed' || inference?.category === 'auth_failed'
              ? 'auth_error'
              : catalog?.state === 'stale'
                ? 'stale'
                : catalog?.error ? 'error' : connected ? 'connected' : 'unverified';
      return {
        ...account,
        auth,
        catalog,
        inference,
        overallState,
      };
    });
    const anyStale = Boolean(check?.stale || summarizedAccounts.some(account => account.catalog?.stale));
    const anyRateLimited = summarizedAccounts.some(account => account.overallState === 'rate_limited');
    const anyConnected = summarizedAccounts.some(account =>
      ['connected', 'stale', 'rate_limited'].includes(account.overallState));
    const status = !available ? 'unsupported'
      : (!usesApiKey && check?.status === 'connected') || anyConnected ? 'connected'
        : check?.status === 'error' || (usesApiKey && accounts?.hostError)
          || (id === 'm365' && inspection.m365AccountError) ? 'error' : 'unverified';
    const healthState = !available ? 'unsupported'
      : anyRateLimited ? 'rate_limited'
        : anyStale ? 'stale'
          : status;
    return {
      id,
      name: definition.name,
      shortName: definition.shortName || definition.name,
      kind: definition.kind,
      host: definition.host || null,
      copilotApiOrigin: definition.copilotApiOrigin || null,
      loginUrl: definition.loginUrl || null,
      hostError: accounts?.hostError === 'GITHUB_CLI_NOT_FOUND' || accounts?.hostError === 'ZHIPU_KEY_READ_FAILED'
        ? accounts.hostError : null,
      supported: available,
      status,
      healthState,
      stale: anyStale,
      checkedAt: check?.lastSuccessAt ?? null,
      lastSuccessAt: check?.lastSuccessAt ?? null,
      lastAttemptAt: check?.lastAttemptAt || check?.checkedAt || null,
      modelCount: check?.modelCount ?? null,
      error: check?.error || (id === 'm365' ? inspection.m365AccountError : accounts?.error || null),
      accountConfigured: providerAccounts.length > 0,
      accountCount: providerAccounts.length,
      activeAccount: accounts?.activeAccount || null,
      defaultAccount: accounts?.defaultAccount || null,
      accounts: summarizedAccounts,
      unassignedAccounts: accounts?.unassignedAccounts || [],
      platformNote: !available
        ? '当前平台不支持 Microsoft 365 Copilot。'
        : definition.id === 'zhipu' ? '密钥保存在本机私有目录。内置模型目录不代表已验证密钥或模型权限。'
        : definition.kind === 'api-key' ? 'API Key 保存在本机系统凭据库中。'
        : definition.kind === 'github'
          ? `复用 ${definition.host} 的 gh Keychain 凭据，不读取注入令牌。`
          : '使用 Microsoft Native Broker，访问令牌不落盘。',
    };
  };

  const noteProviderFailure = (provider, error) => {
    for (const key of modelCache.keys()) {
      if (key === provider || key.startsWith(`${provider}:`)) modelCache.delete(key);
    }
    const previous = providerChecks.get(provider);
    const nowIso = new Date().toISOString();
    providerChecks.set(provider, {
      status: 'error',
      checkedAt: previous?.lastSuccessAt || nowIso,
      lastSuccessAt: previous?.lastSuccessAt || null,
      lastAttemptAt: nowIso,
      modelCount: null,
      error: error instanceof ProxyError ? error.code : 'PROVIDER_CHECK_FAILED',
      statusCode: error instanceof ProxyError ? error.status : 502,
      stale: false,
    });
  };

  const fetchGatewayWithMeta = async (runtime, path, body, signal, providerAccount, provider) => {
    const response = await fetch(`${runtime.url}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        'X-Rockfox-Source': 'admin',
        ...(providerAccount
          ? {
            'X-Rockfox-Provider-Account': providerAccount,
            ...(provider === 'github'
              || definitionById.get(provider)?.kind === 'github'
              ? { 'X-Rockfox-GitHub-Account': providerAccount }
              : {}),
          }
          : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    const requestId = response.headers.get('x-request-id') || null;
    let value;
    try { value = await response.json(); }
    catch {
      const error = new ProxyError(`ADMIN_GATEWAY_HTTP_${response.status}`, response.status);
      if (requestId) error.requestId = requestId;
      throw error;
    }
    if (!response.ok) {
      const code = typeof value?.error?.code === 'string' ? value.error.code : `ADMIN_GATEWAY_HTTP_${response.status}`;
      const error = new ProxyError(code, response.status);
      if (requestId) error.requestId = requestId;
      throw error;
    }
    return { value, requestId, status: response.status };
  };

  const fetchGateway = async (runtime, path, body, signal, providerAccount, provider) =>
    (await fetchGatewayWithMeta(runtime, path, body, signal, providerAccount, provider)).value;

  const scopedGatewayBase = (provider, account, claude = false) => {
    const suffix = claude ? '/claude' : '';
    if (provider === 'unified') return '';
    if (account) {
      if (provider === 'github') return `/github/accounts/${encodeURIComponent(account)}${suffix}`;
      return `/providers/${provider}/accounts/${encodeURIComponent(account)}${suffix}`;
    }
    if (provider === 'github' || provider === 'm365') return `/${provider}${suffix}`;
    return `/providers/${provider}${suffix}`;
  };

  const fetchPaginatedCatalog = async (runtime, provider, providerAccount, signal) => {
    const basePath = `${scopedGatewayBase(provider, providerAccount)}/v1/models`;
    const allModels = [];
    const seenIds = new Set();
    const seenCursors = new Set();
    let afterId = null;
    let pages = 0;
    let firstPage = null;
    let snapshotVersion = null;
    const maxPages = 20;

    while (true) {
      pages++;
      if (pages > maxPages) throwAdmin('CATALOG_PAGINATION_LIMIT_EXCEEDED', 502);
      const query = new URLSearchParams({ include_others: 'true', limit: '1000' });
      if (afterId) query.set('after_id', afterId);
      const page = await fetchGateway(runtime, `${basePath}?${query}`, undefined,
        signal, providerAccount, provider);
      const problem = catalogPageError(page, snapshotVersion);
      if (problem === 'snapshot_changed') throwAdmin('CATALOG_SNAPSHOT_CHANGED', 503);
      if (problem === 'invalid_cursor') throwAdmin('INVALID_MODEL_CURSOR', 502);
      if (problem) throwAdmin('INVALID_MODEL_CATALOG', 502);
      if (pages === 1) {
        firstPage = { ...page, errors: [] };
        snapshotVersion = page.snapshot_version;
      }
      firstPage.partial ||= page.partial || Boolean(page.errors?.length);
      firstPage.stale ||= page.stale || Boolean(page.refresh_error) || Boolean(page.errors?.some(item => item?.stale));
      if (page.refresh_error) firstPage.refresh_error = page.refresh_error;
      for (const error of page.errors || []) {
        if (!firstPage.errors.some(e => e.provider === error.provider
          && e.providerAccount === error.providerAccount && e.code === error.code)) firstPage.errors.push(error);
      }
      for (const item of page.data) {
        if (typeof item?.id === 'string' && seenIds.has(item.id)) {
          throwAdmin('INVALID_MODEL_CATALOG', 502);
        }
        if (typeof item?.id === 'string') seenIds.add(item.id);
        allModels.push(item);
      }
      if (!page.has_more) break;
      const nextCursor = typeof page.last_id === 'string' ? page.last_id : '';
      if (!nextCursor || !page.data.length || seenCursors.has(nextCursor)) {
        throwAdmin('INVALID_MODEL_CURSOR', 502);
      }
      seenCursors.add(nextCursor);
      afterId = nextCursor;
    }

    return {
      ...firstPage,
      data: allModels,
      has_more: false,
      first_id: allModels[0]?.id ?? null,
      last_id: allModels.at(-1)?.id ?? null,
      pages,
      snapshot_version: snapshotVersion,
    };
  };

  const queryModels = async (runtime, provider, providerAccount, force = false) => {
    if (!validProvider(provider)) throwAdmin('INVALID_PROVIDER');
    if (provider === 'm365' && !supported(provider)) throwAdmin('M365_PROVIDER_DISABLED', 503);
    const signal = AbortSignal.timeout(120_000);
    let refreshInfo = null;
    try {
      if (force && typeof providers.refreshCatalog === 'function') {
        const refreshed = await providers.refreshCatalog(signal, {
          provider: provider === 'unified' ? undefined : provider,
          account: providerAccount || undefined,
        });
        if (refreshed && typeof refreshed === 'object' && typeof refreshed.ok === 'boolean') {
          const failedItem = (refreshed.results || []).find(item => !item.ok) || null;
          refreshInfo = {
            attempted: true,
            ok: refreshed.ok,
            attemptedAt: refreshed.attemptedAt || new Date().toISOString(),
            succeeded: refreshed.succeeded ?? 0,
            failed: refreshed.failed ?? 0,
            error: failedItem?.error || null,
            status: failedItem?.status || null,
            results: refreshed.results || [],
          };
        }
      }
      const catalog = await fetchPaginatedCatalog(runtime, provider, providerAccount, signal);
      modelCache.set(`${provider}:${providerAccount || 'default'}`, catalog.data);
      const previous = providerChecks.get(provider);
      const nowIso = new Date().toISOString();
      const isStale = Boolean(catalog.stale || (refreshInfo && !refreshInfo.ok));
      const lastSuccessAt = catalog.last_success_at
        || (isStale ? (previous?.lastSuccessAt || previous?.checkedAt || null) : nowIso);
      const lastAttemptAt = refreshInfo?.attemptedAt
        || catalog.last_attempt_at
        || nowIso;
      const effectiveError = refreshInfo?.error || catalog.refresh_error?.code || null;
      providerChecks.set(provider, {
        status: 'connected',
        checkedAt: lastSuccessAt,
        lastSuccessAt,
        lastAttemptAt,
        modelCount: catalog.data.length,
        error: isStale ? effectiveError : null,
        statusCode: isStale ? (refreshInfo?.status || catalog.refresh_error?.status || 503) : 200,
        stale: isStale,
      });
      return {
        ...catalog,
        provider,
        providerAccount: providerAccount || null,
        checkedAt: lastSuccessAt,
        lastSuccessAt,
        lastAttemptAt,
        stale: isStale,
        ...(refreshInfo ? { refresh: refreshInfo } : {}),
      };
    } catch (error) {
      noteProviderFailure(provider, error);
      throw error;
    }
  };

  const resolveUsageAccount = async (provider, account, signal) => {
    if (provider !== 'github' && definitionById.get(provider)?.kind !== 'github') {
      throwAdmin('GITHUB_PROVIDER_REQUIRED', 400);
    }
    if (account) {
      return provider === 'github'
        ? validateGithubAccount(account)
        : validateProviderAccount(provider, account);
    }
    if (typeof providers.resolveProviderAccount === 'function' && provider !== 'github') {
      return (await providers.resolveProviderAccount(provider, undefined, signal)).account;
    }
    return providers.githubAccount(undefined, signal);
  };

  const smoke = async (runtime, body) => {
    const { provider, model, wire, githubAccount } = body;
    const providerAccount = body.providerAccount || githubAccount || null;
    if (!validProvider(provider)) throwAdmin('INVALID_PROVIDER');
    if (typeof model !== 'string' || !model || model.length > 200) throwAdmin('INVALID_MODEL');
    if (!GATEWAY_WIRES.includes(wire)) throwAdmin('INVALID_WIRE');
    if (body.confirm !== true) throwAdmin('SMOKE_CONFIRMATION_REQUIRED', 409);
    const started = Date.now();
    let selected;
    try {
      const catalog = await queryModels(runtime, provider, providerAccount);
      selected = catalog.data.find(item => item.id === model);
      if (!selected) throwAdmin('MODEL_NOT_FOUND', 404);
      if (!supportsWire(selected, wire)) throwAdmin('MODEL_WIRE_NOT_SUPPORTED', 409);
    } catch (error) {
      if (error && typeof error === 'object' && !error.phase) error.phase = 'catalog_precheck';
      throw error;
    }
    const owner = provider === 'unified' ? selected.provider : provider;
    const spec = smokeRequestSpec(wire, model, owner);
    const path = `${scopedGatewayBase(provider, providerAccount)}/v1/${spec.route}`;
    let result;
    let requestId;
    try {
      const response = await fetchGatewayWithMeta(runtime, path, spec.body,
        AbortSignal.timeout(120_000), providerAccount, provider);
      result = response.value;
      requestId = response.requestId;
    } catch (error) {
      if (error && typeof error === 'object') error.phase = 'inference';
      throw error;
    }
    const ok = validateSmokePayload(wire, result, owner);
    if (!ok) {
      const error = new ProxyError('SMOKE_INVALID_RESPONSE', 502);
      error.phase = 'response_validation';
      if (requestId) error.requestId = requestId;
      throw error;
    }
    return {
      outcome: 'success',
      provider,
      providerAccount,
      model,
      wire,
      durationMs: Date.now() - started,
      requestId,
    };
  };

  const assertCompleteCatalog = catalog => {
    if (catalog.partial || catalog.stale || catalog.has_more
      || (Array.isArray(catalog.errors) && catalog.errors.length > 0)) {
      throwAdmin('INCOMPLETE_MODEL_CATALOG', 503);
    }
  };

  const antigravity = createAntigravityClients({
    directory, home, platform, key, launcher: antigravityLauncher,
    async catalog(runtime, provider, account) {
      const catalog = await queryModels(runtime, provider, account);
      assertCompleteCatalog(catalog);
      return catalog;
    },
  });

  const claudeNativeModels = (candidates, provider) => candidates.filter(item =>
    isClaudeNativeModel(item, provider));

  const preferredMappedClaudeModel = models => {
    if (!models.length) return null;
    const first = models[0];
    const flash = first.providerAccount ? `agnes/${first.providerAccount}/agnes-3.0-flash` : 'agnes-3.0-flash';
    return models.find(item => item.id === flash) || first;
  };

  const prepareConfiguration = async (runtime, body, currentClient) => {
    const { client, provider, githubAccount } = body;
    let { model } = body;
    const providerAccount = body.providerAccount || githubAccount || null;
    if (!validProvider(provider)) throwAdmin('INVALID_PROVIDER');
    if (client === 'vscode') throwAdmin('VSCODE_MANUAL_SECRET_REQUIRED', 409);
    if (!['codex', 'claude', 'claude-code'].includes(client)) throwAdmin('INVALID_CLIENT');
    if (model != null && (typeof model !== 'string' || !model)) throwAdmin('MODEL_REQUIRED');
    if (client === 'claude' && !directory) throwAdmin('ADMIN_STATE_DIRECTORY_REQUIRED', 503);
    if (githubAccount && body.providerAccount && githubAccount !== body.providerAccount) {
      throwAdmin('AMBIGUOUS_PROVIDER_ACCOUNT');
    }
    const catalog = await queryModels(runtime, provider, providerAccount);
    assertCompleteCatalog(catalog);
    const candidates = catalog.data.filter(item => provider !== 'unified' || !item.isDefaultAlias);
    let modelChange;
    let claudeCatalog = catalog.data;
    if (client === 'codex' && model == null) {
      const current = currentClient ?? (await inspectLocalClients(runtime)).clients.find(row => row.id === client);
      const compatible = candidates.filter(supportsCodexResponses);
      const original = current.provider === provider && current.providerAccount === providerAccount ? current.model : null;
      model = compatible.find(item => item.id === original)?.id ?? preferredModel(compatible)?.id;
      if (original && original !== model && model) modelChange = { previous: original, next: model };
    }
    if (client === 'codex' && !candidates.some(item => item.id === model && supportsCodexResponses(item))) {
      throwAdmin('LIVE_RESPONSES_MODEL_REQUIRED', 409);
    }
    if (client === 'claude-code') {
      const compatible = candidates.filter(supportsClaudeMessages);
      if (!compatible.length) throwAdmin('LIVE_CLAUDE_MESSAGES_MODEL_REQUIRED', 409);
      if (model == null) {
        const current = currentClient ?? (await inspectLocalClients(runtime)).clients.find(row => row.id === client);
        const original = current?.provider === provider && current?.providerAccount === providerAccount ? current.model : null;
        model = compatible.find(item => item.id === original)?.id ?? preferredModel(compatible)?.id ?? compatible[0].id;
        if (original && original !== model && model) modelChange = { previous: original, next: model };
      } else if (!compatible.some(item => item.id === model)) {
        throwAdmin('LIVE_CLAUDE_MESSAGES_MODEL_REQUIRED', 409);
      }
    }
    if (client === 'claude') {
      const native = claudeNativeModels(candidates, provider);
      const mapped = candidates.filter(item => supportsClaudeMapping(item, provider));
      const allDesktop = candidates.filter(item => supportsClaudeDesktop(item, provider));
      if (model != null) {
        if (mapped.some(item => item.id === model)) {
          // Keep explicit single-model mapped route.
        } else if (native.some(item => item.id === model)) {
          model = null;
        } else {
          throwAdmin('LIVE_CLAUDE_MESSAGES_MODEL_REQUIRED', 409);
        }
      } else if (!allDesktop.length) {
        throwAdmin('LIVE_CLAUDE_MESSAGES_MODEL_REQUIRED', 409);
      }
      if ((model != null || mapped.length > 0) && provider !== 'unified' && !providerAccount) {
        throwAdmin('AMBIGUOUS_PROVIDER_ACCOUNT');
      }
      if (!model) claudeCatalog = allDesktop;
    }
    const options = { client, url: runtime.url, directory, provider, providerAccount, home, platform, env,
      model: client === 'codex' || client === 'claude' || client === 'claude-code' ? (model ?? null) : null,
      catalog: client === 'claude' ? claudeCatalog : catalog.data };
    const plan = await planClientConfiguration(options);
    if (modelChange) plan.modelChange = modelChange;
    plan.expectedHashes.selection = createHash('sha256')
      .update(JSON.stringify([client, provider, providerAccount, plan.model, plan.endpoint, catalog.snapshot_version]))
      .digest('hex');
    return { plan, options, candidates };
  };

  function desktopLifecycle(installation) {
    const { status, running, pid, startedAt, path, version, appId } = installation;
    const action = running === true ? 'restart' : 'start';
    const issue = lifecycleIssue(installation, action);
    const revision = createHash('sha256').update(JSON.stringify([
      status, running, pid, startedAt, path, version, appId, issue,
    ])).digest('hex');
    return { action: issue ? null : action, issue, revision };
  }

  async function applyDesktopLifecycle(client, action, installation) {
    const inspect = async () => (await hub.inspect(client)).installation;
    if (!installation) installation = await inspect();
    const lifecycle = desktopLifecycle(installation);
    if (lifecycle.action !== action) return { outcome: 'launch_failed', code: lifecycle.issue || 'CLIENT_STATE_CHANGED' };
    const restart = clientHubOptions?.restart ?? (home === homedir() ? restartClientApp : null);
    const result = await restart?.(client, { platform, allowQuit: action === 'restart', expected: installation, inspect });
    if (restart) void inspect().catch(() => {});
    return result?.restarted ? { outcome: action === 'restart' ? 'restarted' : 'started' }
      : { outcome: 'launch_failed', code: /^CLIENT_[A-Z_]+$/.test(result?.reason)
        ? result.reason : result?.reason === 'restart_confirmation_required' ? 'CLIENT_STATE_CHANGED' : 'CLIENT_OPEN_FAILED' };
  }

  const previewClientConfiguration = async (runtime, body) => {
    const { plan } = await prepareConfiguration(runtime, body);
    await initializeHub(runtime);
    const lifecycle = desktopLifecycle((await hub.inspect(body.client)).installation);
    return {
      outcome: 'preview',
      ...plan,
      lifecycle,
      targetFiles: plan.targetFiles.map(({ rawPath, ...rest }) => ({
        ...rest,
        path: displayPath(rawPath, home),
      })),
    };
  };

  const configureClient = async (runtime, body, prepared, connection) => {
    if (body.confirm !== true) throwAdmin('CONFIGURATION_CONFIRMATION_REQUIRED', 409);
    const { plan, options } = prepared ?? await prepareConfiguration(runtime, body);
    const { client, provider, providerAccount, model } = options;
    if (!body.expectedHashes?.selection) throwAdmin('CONFIG_PREVIEW_REQUIRED', 409);
    if (body.expectedHashes.selection !== plan.expectedHashes.selection) {
      throwAdmin('CONFIG_TARGET_CHANGED_SINCE_PREVIEW', 409);
    }
    for (const [role, hash] of Object.entries(plan.expectedHashes)) {
      if (body.expectedHashes[role] !== hash) throwAdmin('CONFIG_FILE_CHANGED_SINCE_PREVIEW', 409);
    }
    const action = client === 'claude-code' ? null
      : connection ? connection.action : body.restart === true ? 'restart' : body.launch === true ? 'start' : null;
    const installation = await observeBeforeWrite(runtime, client);
    const lifecycle = client === 'claude-code' ? { action: null, issue: null, revision: null } : desktopLifecycle(installation);
    if (action) {
      if (lifecycle.issue) throwAdmin(lifecycle.issue, 409);
      if (action !== lifecycle.action || (connection?.revision ?? body.lifecycleRevision) !== lifecycle.revision) {
        if (!connection?.afterInstall) throwAdmin('CLIENT_STATE_CHANGED', 409);
        if (action !== lifecycle.action) throwAdmin('CLIENT_STATE_CHANGED', 409);
      }
    }
    const configure = client === 'codex' ? configureCodex
      : client === 'claude-code' ? configureClaudeCode : configureClaude;
    const claudeScope = client === 'claude' && model ? claudeMapping(provider, providerAccount, model).path
      : client === 'claude' && plan.mappedCatalog ? claudeCatalogMapping(provider, providerAccount).path : '';
    const result = await configure({ ...options, key: clientKey(key, client, claudeScope) });
    const execution = action ? await applyDesktopLifecycle(client, action, installation)
      : { outcome: 'saved', ...(lifecycle.issue ? { code: lifecycle.issue } : {}) };
    return {
      outcome: 'success', client, provider, providerAccount,
      ...(client === 'codex' ? { model, catalogWritten: Boolean(result.catalogPath) } : model ? { model } : {}),
      backupCreated: Boolean(result.backup),
      lifecycle: execution,
      restarted: execution.outcome === 'restarted',
    };
  };

  const inspectLocalClients = runtime => inspectClients({
    directory, home, platform, env, url: runtime.url, m365Supported: supported('m365'), key,
  });
  const configClientId = id => (id === 'codex-cli' ? 'codex' : id);
  const plans = createConnectionPlans();
  const connecting = new Map();
  async function clientOperation(client, operation, wait = false) {
    const resource = configClientId(client);
    if (wait) {
      while (connecting.has(resource)) await connecting.get(resource);
    } else {
      const job = hub.currentJob();
      if (job && configClientId(job.client) === resource && !['completed', 'failed', 'cancelled'].includes(job.phase)) {
        throwAdmin('CLIENT_INSTALL_BUSY', 409);
      }
      if (connecting.has(resource)) throwAdmin('CLIENT_BUSY', 409);
    }
    const { promise, resolve } = Promise.withResolvers();
    connecting.set(resource, promise);
    try { return await operation(); } finally {
      connecting.delete(resource);
      resolve();
    }
  }
  const initializeHub = (runtime, inspected, sessions) => hub.initialize(async () => {
    const legacy = inspected || await inspectLocalClients(runtime);
    const saved = sessions || await antigravity.state();
    return [
      ...legacy.clients.filter(item => item.status === 'configured').map(item => item.id),
      ...saved.filter(item => item.saved).map(item => `antigravity-${item.client}`),
    ];
  });
  async function observeSettings(id, installation, inspection, saved) {
    if (!installation.running || !Number.isFinite(installation.startedAt)) return false;
    let settings = saved ?? null;
    if (id !== 'antigravity-app') {
      if (!inspection.restartSettings[id]) return false;
      const catalog = id === 'codex' && inspection.managedCatalog
        ? await fileContentHash(inspection.managedCatalog) : null;
      settings = [...inspection.restartSettings[id], catalog];
    }
    const changed = await hub.restartRequired(id, installation, settings);
    if (changed) restarts.set(id, installation);
    else restarts.delete(id);
    return changed;
  }
  async function shortcuts(runtime, refresh) {
    if (refresh) {
      const checked = await Promise.all(hub.members().map(member => hub.inspect(member.id)));
      const running = checked.filter(({ id, installation }) =>
        ['codex', 'claude', 'antigravity-app'].includes(id) && installation.running);
      if (running.length) {
        const inspection = await inspectLocalClients(runtime);
        const app = (await antigravity.state()).find(row => row.client === 'app');
        for (const { id, installation } of running) {
          if (id === 'antigravity-app' && app?.error) throwAdmin(app.error, 409);
          await observeSettings(id, installation, inspection, app?.saved);
        }
      }
    }
    const members = hub.members().map(({ id, name, kind, installation }) => {
      const pending = restarts.get(id);
      const action = primaryClientAction({ kind, installation, restartRequired: pending && sameDesktopState(pending, installation) });
      return { id, name, action: lifecycleIssue(installation, action) ? 'manage' : action };
    });
    return { members, authorizationRequired, job: hub.currentJob() };
  }
  async function observeBeforeWrite(runtime, id) {
    if (!['codex', 'claude', 'antigravity-app'].includes(id)) return;
    const { installation } = await hub.inspect(id);
    if (!installation.running || !Number.isFinite(installation.startedAt)) return installation;
    if (id === 'antigravity-app') {
      const app = (await antigravity.state()).find(row => row.client === 'app');
      if (app.error) throwAdmin(app.error, 409);
      await observeSettings(id, installation, null, app.saved);
    } else {
      await observeSettings(id, installation, await inspectLocalClients(runtime));
    }
    return installation;
  }
  async function vscodePlan(runtime, { provider, account = null }, force = false) {
    if (provider === 'unified') {
      if (account) throwAdmin('AMBIGUOUS_PROVIDER_ACCOUNT');
    } else if (provider === 'github') validateGithubAccount(account);
    else if (account) validateProviderAccount(provider, account);
    const catalog = await queryModels(runtime, provider, account, force);
    assertCompleteCatalog(catalog);
    const target = await inspectVSCodeTargetGroup({ home, platform, env, url: runtime.url });
    const models = vscodeSetupModels(catalog.data, runtime.url, provider, account);
    const revision = createHash('sha256').update(JSON.stringify([
      provider, account, models, catalog.snapshot_version, target.hash,
    ])).digest('hex');
    return {
      catalog, target, summary: { client: 'vscode', provider, account, action: 'configure', launch: false,
        modelCount: models.length, models, revision, conflict: Boolean(target.conflict),
        targetGroup: { ready: target.ready, groupName: target.groupName, path: displayPath(target.path, home) } },
    };
  }
  async function applyVSCode(runtime, body) {
    if (body.confirm !== true) throwAdmin('CONFIGURATION_CONFIRMATION_REQUIRED', 409);
    await initializeHub(runtime);
    return clientOperation('vscode', async () => {
      const { catalog, target, summary } = await vscodePlan(runtime, body);
      if (body.revision && body.revision !== summary.revision) throwAdmin('CONFIG_TARGET_CHANGED_SINCE_PREVIEW', 409);
      if (summary.conflict && body.replace !== true) throwAdmin('CLIENT_REPLACE_CONFIRMATION_REQUIRED', 409);
      if (summary.conflict && !body.revision) throwAdmin('CONFIG_PREVIEW_REQUIRED', 409);
      const { provider, account } = summary;
      const written = await configureVSCode({
        home, platform, env, url: runtime.url, provider, providerAccount: account, catalog: catalog.data, expectedHash: target.hash,
      });
      await verifyDesktop(runtime, 'vscode', { provider, account });
      const members = await hub.membership('vscode', true);
      return { outcome: 'success', groupName: written.groupName, modelCount: written.modelCount,
        backupCreated: written.backupCreated, members };
    });
  }
  async function connectionPlan(runtime, body) {
    const { client } = body;
    const item = await hub.inspect(client);
    if (item.job && !['completed', 'failed', 'cancelled'].includes(item.job.phase)) {
      throwAdmin('CLIENT_INSTALL_BUSY', 409);
    }
    const missing = item.installation.status === 'missing' && item.automatic;
    if (!missing && item.installation.status !== 'installed') {
      throwAdmin(item.installation.code || 'CLIENT_MANUAL_INSTALL_REQUIRED', 409);
    }
    if (client === 'vscode') {
      if (missing) {
        const release = await hub.plan(client);
        return { summary: { client, action: 'install', release, revision: release.revision, launch: false } };
      }
      const current = (await inspectLocalClients(runtime)).clients.find(row => row.id === client);
      const reuse = body.provider === undefined && current.status === 'configured';
      const provider = reuse ? current.provider : body.provider ?? 'unified';
      const account = reuse ? current.providerAccount : body.account;
      return vscodePlan(runtime, { provider, account });
    }
    const session = client === 'antigravity-cli' ? 'cli' : client === 'antigravity-app' ? 'app' : null;
    const codexCli = client === 'codex-cli';
    const claudeCode = client === 'claude-code';
    const cliClient = codexCli || claudeCode;
    const configClient = codexCli ? 'codex' : client;
    let target;
    let prepared;
    let choices;
    let running = item.installation.running === true;
    let conflict = false;
    let unchanged = false;
    let files = [];
    let proof;
    let pending = false;
    if (session) {
      const prior = (await antigravity.state()).find(row => row.client === session);
      if (prior.error) throwAdmin(prior.error, 409);
      target = body.provider === undefined && prior.saved ? prior.saved
        : { provider: body.provider ?? 'unified', account: body.account ?? null, model: body.model ?? null };
      const preview = await antigravity.preview(runtime, { ...target, client: session });
      const absent = session === 'cli' ? 'ANTIGRAVITY_CLI_NOT_FOUND' : 'ANTIGRAVITY_APP_NOT_VERIFIED';
      if (preview.issue && !(missing && preview.issue === absent)) throwAdmin(preview.issue, 409);
      running = preview.running;
      choices = preview.choices.map(choice => choice.model);
      proof = preview.choices.find(choice => choice.model === target.model)?.revision;
      if (!proof && target.model == null && !choices.includes(null)) {
        return { summary: { client, ...target, choices, modelCount: choices.length, selectModel: true } };
      }
      if (!proof) throwAdmin('MODEL_NOT_FOUND', 409);
      unchanged = preview.previous?.provider === target.provider && preview.previous.account === target.account
        && preview.previous.model === target.model;
    } else {
      if (!['codex', 'codex-cli', 'claude', 'claude-code'].includes(client)) throwAdmin('VSCODE_MANUAL_SECRET_REQUIRED', 409);
      const inspection = await inspectLocalClients(runtime);
      const current = inspection.clients.find(row => row.id === configClient);
      if (current.error) throwAdmin(current.error, 409);
      conflict = current.conflict;
      const reuse = body.provider === undefined && current.status === 'configured';
      const provider = reuse ? current.provider : body.provider ?? 'unified';
      const account = reuse ? current.providerAccount : body.account ?? null;
      if (provider === 'unified' && account) throwAdmin('AMBIGUOUS_PROVIDER_ACCOUNT');
      if (provider === 'github') validateGithubAccount(account);
      else if (account) validateProviderAccount(provider, account);
      prepared = await prepareConfiguration(runtime, {
        client: configClient, provider, providerAccount: account, model: body.model,
      }, current);
      const { plan, candidates } = prepared;
      target = { provider, account, model: plan.model };
      const native = configClient === 'claude' ? claudeNativeModels(candidates, provider) : [];
      const mapped = configClient === 'claude' ? candidates.filter(item => supportsClaudeMapping(item, provider)) : [];
      const allDesktop = configClient === 'claude' ? candidates.filter(item => supportsClaudeDesktop(item, provider)) : [];
      const explicitModels = configClient === 'claude' && !plan.mappedSlots ? claudeInferenceModels(native) : null;
      choices = configClient === 'claude'
        ? (plan.mappedModel ? mapped.map(m => m.id)
          : plan.mappedCatalog ? allDesktop.map(m => m.id)
            : explicitModels ?? native.map(m => m.id))
        : configClient === 'claude-code'
          ? candidates.filter(supportsClaudeMessages).map(m => m.id)
          : candidates.filter(supportsCodexResponses).map(m => m.id);
      unchanged = current.status === 'configured' && (current.attributed || current.credentialProtected === true) && !current.configurationIssue
        && current.catalogSync !== 'manual'
        && current.provider === provider && current.providerAccount === account
        && (configClient === 'claude'
          ? (plan.mappedModel
            ? current.mapped === true && current.model === plan.model
            : plan.mappedCatalog
              ? current.mapped === true && !current.model && JSON.stringify(inspection.claudeModelIds) === JSON.stringify(plan.mappedSlots)
              : !current.mapped && JSON.stringify(inspection.claudeModelIds) === JSON.stringify(explicitModels))
          : current.model === plan.model);
      if (!unchanged) files = plan.targetFiles.map(f => ({ path: displayPath(f.rawPath, home), diff: f.diffPreview }));
      if (!cliClient && unchanged && running) pending = await observeSettings(client, item.installation, inspection);
      proof = plan.expectedHashes;
    }
    const release = missing ? await hub.plan(client) : null;
    const desktop = session || cliClient || missing ? null : desktopLifecycle(item.installation);
    const noRestartNeeded = !cliClient && unchanged && running && !pending;
    const action = desktop ? (noRestartNeeded ? null : desktop.action)
      : cliClient || session === 'cli' ? 'session' : running ? 'restart' : 'start';
    const issue = noRestartNeeded ? null : desktop?.issue ?? null;
    if (body.launch === true && issue) throwAdmin(issue, 409);
    const launch = Boolean(action && body.launch !== false);
    const revision = createHash('sha256').update(JSON.stringify([
      client, target, proof, running, conflict, unchanged, action, launch, release?.revision,
      desktop?.revision, item.installation.version, item.installation.path,
    ])).digest('hex');
    const modelCount = prepared?.plan.mappedModel ? 1 : choices.filter(Boolean).length;
    return { summary: { client, ...target, running, conflict, unchanged, choices, modelCount, files, release, revision,
      ...(prepared?.plan.explicitModelList && { explicitModelList: true }),
      ...(prepared?.plan.mappedCatalog && { mappedCatalog: true }),
      ...(prepared?.plan.mappedSlots && {
        ...(prepared.plan.mappedModel && { mappedModel: prepared.plan.mappedModel }),
        mappedSlots: prepared.plan.mappedSlots,
      }),
      action, launch, issue, modelChange: prepared?.plan.modelChange }, prepared, session, proof, desktop, installation: item.installation };
  }
  async function connect(runtime, body) {
    const { client, launch, confirm, revision } = body;
    if (confirm !== true || typeof launch !== 'boolean' || !revision) throwAdmin('CONFIGURATION_CONFIRMATION_REQUIRED', 409);
    return clientOperation(client, async () => {
      const { summary, prepared, session, proof, desktop, installation } = await connectionPlan(runtime, body);
      if (summary.selectModel) throwAdmin('ANTIGRAVITY_MODEL_REQUIRED', 409);
      if (summary.revision !== revision) throwAdmin('CONFIG_TARGET_CHANGED_SINCE_PREVIEW', 409);
      if (summary.conflict && body.replace !== true) throwAdmin('CLIENT_REPLACE_CONFIRMATION_REQUIRED', 409);
      if (launch !== summary.launch) throwAdmin('CLIENT_STATE_CHANGED', 409);
      const restart = launch && summary.action === 'restart';
      if (restart && body.restart !== true) throwAdmin('CLIENT_RESTART_CONFIRMATION_REQUIRED', 409);
      const apply = async installed => {
        if (session) {
          await observeBeforeWrite(runtime, client);
          return antigravity.configure(runtime, {
            client: session, provider: summary.provider, account: summary.account, model: summary.model,
            revision: proof, launch, restart, confirm: true,
          });
        }
        if (client === 'codex-cli' || client === 'claude-code') {
          const targetClient = client === 'codex-cli' ? 'codex' : 'claude-code';
          if (!summary.unchanged) {
            await configureClient(runtime, {
              client: targetClient, confirm, expectedHashes: proof, provider: summary.provider,
              providerAccount: summary.account, model: summary.model,
            }, summary.release ? undefined : prepared, { action: null, revision: null, afterInstall: Boolean(summary.release) });
          } else {
            const checked = summary.release ? await prepareConfiguration(runtime, {
              client: targetClient, provider: summary.provider, providerAccount: summary.account, model: summary.model,
            }) : prepared;
            if (JSON.stringify(checked.plan.expectedHashes) !== JSON.stringify(proof)) {
              throwAdmin('CONFIG_TARGET_CHANGED_SINCE_PREVIEW', 409);
            }
          }
          if (!launch) return { outcome: 'saved' };
          try {
            const launcher = client === 'claude-code'
              ? (clientHubOptions?.openClaudeSession ?? openClaudeCodeSession)
              : (clientHubOptions?.openSession ?? openCodexCliSession);
            await launcher({ directory, home, platform, env });
            return { outcome: 'terminal' };
          } catch (error) {
            return { outcome: 'launch_failed', code: error instanceof ProxyError ? error.code : 'CLIENT_OPEN_FAILED' };
          }
        }
        if (summary.unchanged) {
          const checked = summary.release ? await prepareConfiguration(runtime, {
            client, provider: summary.provider, providerAccount: summary.account, model: summary.model,
          }) : prepared;
          if (JSON.stringify(checked.plan.expectedHashes) !== JSON.stringify(proof)) {
            throwAdmin('CONFIG_TARGET_CHANGED_SINCE_PREVIEW', 409);
          }
          if (!launch || installed?.running) return { outcome: 'saved', ...(summary.issue ? { code: summary.issue } : {}) };
          return applyDesktopLifecycle(client, summary.action, summary.release ? undefined : installation);
        }
        const configured = await configureClient(runtime, {
          client, confirm, expectedHashes: proof, provider: summary.provider,
          providerAccount: summary.account, model: summary.model,
        }, summary.release ? undefined : prepared, { action: launch && !installed?.running ? summary.action : null,
          revision: desktop?.revision, afterInstall: Boolean(summary.release) });
        if (installed?.running) return { outcome: 'saved', code: 'CLIENT_RESTART_CONFIRMATION_REQUIRED' };
        return configured.lifecycle;
      };
      if (summary.release) {
        const job = await hub.start({ client, revision: summary.release.revision, confirm: true },
          installed => clientOperation(client, () => apply(installed), true));
        return { job };
      }
      const result = await apply();
      await hub.membership(client, true, result);
      return result;
    });
  }
  function clientCatalogs(runtime) {
    const catalogs = new Map();
    return function models(provider, account) {
      const id = JSON.stringify([provider, account || null]);
      if (!catalogs.has(id)) {
        catalogs.set(id, queryModels(runtime, provider, account).then(result => {
          assertCompleteCatalog(result);
          return result.data.filter(item => !item.isDefaultAlias);
        }));
      }
      return catalogs.get(id);
    };
  }

  async function desktopAvailability(inspection, id, models) {
    const keyId = configClientId(id);
    const info = inspection.clients.find(row => row.id === keyId);
    if (info?.status !== 'configured') throwAdmin(info?.error || 'CLIENT_CONFIGURATION_NOT_FOUND', 409);
    if (keyId === 'vscode') {
      const compatible = new Set();
      const checked = new Set();
      const unavailableModels = [];
      for (const { id: modelId, target } of inspection.vscodeBindings) {
        const wire = wireForEndpoint(target.endpoint);
        const binding = JSON.stringify([target.provider, target.account, modelId, wire]);
        if (checked.has(binding)) continue;
        checked.add(binding);
        const list = await models(target.provider, target.account);
        const model = list.find(m => m.id === modelId);
        if (model && supportsVSCodeModel(model, target)) {
          compatible.add(`${target.provider}/${target.account || ''}/${modelId}`);
        } else {
          unavailableModels.push({ id: modelId, wire, provider: target.provider, account: target.account,
            code: model ? 'MODEL_WIRE_NOT_SUPPORTED' : 'MODEL_NOT_FOUND' });
        }
      }
      return { modelCount: compatible.size, unavailableModels, issue: compatible.size ? null : 'MODEL_NOT_FOUND' };
    }
    const list = await models(info.provider, info.providerAccount);
    if (keyId === 'claude' && info.mapped) {
      if (info.model) {
        const target = list.find(item => item.id === info.model && supportsClaudeMapping(item, info.provider));
        return { modelCount: target ? 1 : 0, issue: target ? info.configurationIssue : 'MODEL_NOT_FOUND' };
      }
      const compatible = list.filter(item =>
        (info.provider !== 'unified' || !item.isDefaultAlias) && supportsClaudeDesktop(item, info.provider));
      if (!compatible.length) return { modelCount: 0, issue: 'MODEL_NOT_FOUND' };
      if (JSON.stringify(inspection.claudeModelIds) !== JSON.stringify(claudeCatalogSlots(compatible, info.provider))) {
        return { modelCount: compatible.length, issue: 'CLAUDE_MODEL_LIST_CHANGED' };
      }
      return { modelCount: compatible.length, issue: info.configurationIssue };
    }
    const compatible = keyId === 'codex'
      ? list.filter(supportsCodexResponses)
      : keyId === 'claude-code'
        ? list.filter(supportsClaudeMessages)
        : claudeNativeModels(list, info.provider);
    if (keyId === 'claude' && compatible.length
      && JSON.stringify(inspection.claudeModelIds) !== JSON.stringify(claudeInferenceModels(compatible))) {
      return { modelCount: compatible.length, issue: 'CLAUDE_MODEL_LIST_CHANGED' };
    }
    const missing = !compatible.length
      || (keyId === 'codex' && !compatible.some(item => item.id === info.model))
      || (keyId === 'claude-code' && info.model && !compatible.some(item => item.id === info.model));
    return { modelCount: compatible.length, issue: missing ? 'MODEL_NOT_FOUND' : info.configurationIssue };
  }

  async function verifyDesktop(runtime, id, supplier) {
    const keyId = configClientId(id);
    const inspection = await inspectLocalClients(runtime);
    const scoped = keyId === 'vscode' && supplier ? {
      ...inspection,
      vscodeBindings: inspection.vscodeBindings.filter(({ target }) =>
        target.provider === supplier.provider && target.account === supplier.account),
    } : inspection;
    const { issue } = await desktopAvailability(scoped, keyId, clientCatalogs(runtime));
    if (issue) throwAdmin(issue, 409);
    const current = await inspectLocalClients(runtime);
    const target = snapshot => keyId === 'vscode' ? snapshot.vscodeBindings
      : keyId === 'claude' ? snapshot.restartSettings.claude : snapshot.clients.find(row => row.id === keyId);
    if (JSON.stringify(target(current)) !== JSON.stringify(target(inspection))) throwAdmin('CLIENT_STATE_CHANGED', 409);
  }

  async function clientInsights(runtime) {
    const [inspection, sessions, history] = await Promise.all([
      inspectLocalClients(runtime), antigravity.state(), usageRecords(),
    ]);
    const models = clientCatalogs(runtime);
    const results = [];
    const now = Date.now();
    const clientIds = new Set([undefined]); // Include the separate unattributed count.
    for (const member of hub.members()) {
      const { id, installation } = member;
      const keyId = configClientId(id);
      clientIds.add(keyId);
      const info = inspection.clients.find(row => row.id === keyId);
      const saved = sessions.find(row => `antigravity-${row.client}` === id)?.saved;
      const health = clientHealth(history.records, keyId, now);
      const result = { id, health, modelCount: null, restartRequired: false };
      if (['codex', 'claude'].includes(id)) result.lifecycle = desktopLifecycle(installation);
      results.push(result);
      if (!saved && info?.status !== 'configured') continue;
      try {
        result.restartRequired = await observeSettings(id, installation, inspection, saved);
        if (!saved) {
          Object.assign(result, await desktopAvailability(inspection, keyId, models));
        } else {
          const list = await models(saved.provider, saved.account);
          const compatible = list.filter(item => supportsAntigravity(item, saved.provider === 'unified')
            && (!saved.model || item.id === saved.model));
          result.modelCount = compatible.length;
          if (!saved.model && compatible.length > 32) result.issue = 'ANTIGRAVITY_MODEL_REQUIRED';
          if (!compatible.length) result.issue = 'MODEL_NOT_FOUND';
        }
      } catch (error) {
        result.issue = error instanceof ProxyError ? error.code : 'PROVIDER_CHECK_FAILED';
      }
    }
    const historyWindow = history.windowFor(row => clientIds.has(row.clientId) && isClientInference(row, now));
    return { results, historyWindow, unattributed: clientHealth(history.records, undefined, now).requests };
  }
  const state = async runtime => {
    await hydrateHistory();
    const inspection = await inspectLocalClients(runtime);
    const sessions = await antigravity.state();
    let clientHub;
    try {
      await initializeHub(runtime, inspection, sessions);
      clientHub = { members: hub.members(), job: hub.currentJob() };
      for (const member of clientHub.members) {
        const last = records.findLast(record => record.clientId === member.id && ['chat', 'responses', 'messages'].includes(record.action)
          && record.requestSource === 'client' && Date.now() - Date.parse(record.timestamp) < 24 * 60 * 60_000);
        if (last) member.lastCall = { id: last.id, outcome: last.outcome, timestamp: last.timestamp };
      }
    } catch (error) {
      clientHub = { members: [], error: error instanceof ProxyError ? error.code : 'CLIENT_STATE_WRITE_FAILED' };
    }
    const accounts = await accountStates(AbortSignal.timeout(20_000));
    const accountsByProvider = new Map(accounts.map(item => [item.providerId, item]));
    const summaries = {
      gateway: {
        ...(development && { development: true }),
        status: runtime.closing ? 'degraded' : 'running',
        url: runtime.url,
        adminUrl: `${runtime.url}/admin`,
        startedAt,
        uptimeSeconds: Math.max(0, Math.floor((Date.now() - Date.parse(startedAt)) / 1000)),
        host: '127.0.0.1',
        node: process.version,
        platform,
      },
      providers: definitions.map(provider =>
        providerSummary(provider.id, inspection, accountsByProvider.get(provider.id))),
      metrics: metricSummary(records, runtime.active, maximumConcurrent),
      clients: inspection.clients,
      antigravity: sessions,
      clientHub,
      remote: remoteManager ? remoteManager.status() : null,
      limits: {
        maximumConcurrent,
        maximumRequestBytes: maximum,
        timeoutMs,
      },
      storage: {
        stateDirectory: development ? directory : displayPath(directory, home) || '仅内存测试状态',
        serviceName: development ? 'Rockfox Camp Dev' : SERVICE_NAME,
        startupName: development ? null : platform === 'darwin' ? SERVICE_LABEL : platform === 'win32' ? SERVICE_NAME : null,
        runtimeDirectory: displayPath(import.meta.dirname, home),
        canOpenDirectory: systemSupported && Boolean(system && directory),
        ...(platform === 'win32' ? {
          cliPath: fileURLToPath(new URL('./cli.mjs', import.meta.url)),
          nodePath: process.execPath,
          windowsStateDirectory: directory,
        } : {}),
      },
      recent: [...records]
        .filter(record => record.action && record.action !== 'unknown')
        .reverse()
        .slice(0, 12).map(diagnosticRecord),
      serverTime: new Date().toISOString(),
    };
    summaries.health = analyzeRuntimeHealth({
      records,
      providers: summaries.providers,
    });
    authorizationRequired = summaries.providers.some(provider =>
      provider.supported && provider.accounts.some(account => account.overallState === 'auth_error'));
    return summaries;
  };

  const execute = async ({ id, method }, body, runtime, localControl = false) => {
    if (method !== 'GET' && runtime.closing) {
      throwAdmin('GATEWAY_ADMISSION_STOPPED', 503);
    }
    if (development && (id.startsWith('legacy.github.')
      || id === 'quota' || id.startsWith('billing.') || id === 'service.startup.set' || id === 'system.openDirectory')) {
      throwAdmin('DEV_OPERATION_DISABLED', 403);
    }
    const force = body.refresh === true || body.refresh === 'true';
    if (id === 'overview') return state(runtime);
    if (id === 'service.startup') return loginStartup();
    if (id === 'service.startup.set' || id === 'system.openDirectory') {
      controlOperation(id, body);
      if (body.confirm !== true) throwAdmin('RUNTIME_CONFIRMATION_REQUIRED', 409);
      if (!systemSupported) throwAdmin('STARTUP_PLATFORM_UNAVAILABLE', 409);
      if (!system || !directory) throwAdmin('STANDALONE_RUNTIME_REQUIRED', 409);
      if (id === 'system.openDirectory') {
        await system.openDirectory();
        return { outcome: 'requested' };
      }
      if (typeof body.enabled !== 'boolean') throwAdmin('INVALID_OPERATION_INPUT');
      if (!system.managed) throwAdmin('RUNTIME_NOT_CONFIGURED', 409);
      if (changingStartup) throwAdmin('STARTUP_BUSY', 409);
      changingStartup = true;
      try { return await system.setStartup(body.enabled, localControl); }
      finally { changingStartup = false; }
    }
    if (id === 'accounts.list') {
      const provider = body.provider;
      if (provider) {
        if (!definitionById.has(provider)) throwAdmin('INVALID_PROVIDER');
        return accountState(provider, AbortSignal.timeout(20_000), force);
      }
      return { object: 'list', data: await accountStates(AbortSignal.timeout(20_000), force) };
    }
    if (id === 'accounts.default') {
      if (body.confirm !== true) throwAdmin('PROVIDER_ACCOUNT_CONFIRMATION_REQUIRED', 409);
      if (!definitionById.has(body.provider)) throwAdmin('INVALID_PROVIDER');
      const provider = body.provider;
      const account = validateProviderAccount(provider, body.account);
      const selected = await providers.setProviderDefaultAccount(
        provider,
        account,
        AbortSignal.timeout(15_000),
      );
      accountCache.clear();
      return { outcome: 'success', provider, defaultAccount: selected };
    }
    if (id === 'accounts.assign') {
      if (body.confirm !== true) throwAdmin('PROVIDER_ACCOUNT_ASSIGNMENT_REQUIRED', 409);
      if (!definitionById.has(body.provider)) throwAdmin('INVALID_PROVIDER');
      const account = validateProviderAccount(body.provider, body.account);
      const selected = await providers.assignProviderAccount(
        body.provider,
        account,
        AbortSignal.timeout(20_000),
      );
      accountCache.clear();
      return { outcome: 'success', provider: body.provider, account: selected };
    }
    if (id === 'accounts.login') {
      controlOperation(id, body);
      if (body.confirm !== true) throwAdmin('PROVIDER_LOGIN_CONFIRMATION_REQUIRED', 409);
      if (!definitionById.has(body.provider)) throwAdmin('INVALID_PROVIDER');
      const account = body.account != null
        ? (body.provider === 'github'
          ? validateGithubAccount(body.account)
          : validateProviderAccount(body.provider, body.account))
        : undefined;
      const options = account ? { account } : {};
      const usesApiKey = definitionById.get(body.provider).kind === 'api-key';
      if (usesApiKey) {
        if (body.provider === 'agnes') {
          controlOperation(id, body);
          if (safeTokenEqual(body.apiKey, key)
            || ['codex', 'claude', 'claude-code', 'vscode'].some(client => safeTokenEqual(body.apiKey, clientKey(key, client)))) {
            throwAdmin('INVALID_AGNES_API_KEY');
          }
        }
        options.apiKey = body.apiKey;
      } else if (body.apiKey !== undefined) {
        throwAdmin('INVALID_OPERATION_INPUT');
      }
      const result = await providers.startProviderLogin(body.provider, AbortSignal.timeout(20_000), options);
      if (usesApiKey || result.mode === 'api-key') {
        accountCache.clear();
        providerChecks.delete(body.provider);
      }
      return result;
    }
    if (id === 'accounts.remove') {
      if (body.confirm !== true) throwAdmin('PROVIDER_ACCOUNT_REMOVE_CONFIRMATION_REQUIRED', 409);
      if (!definitionById.has(body.provider)) throwAdmin('INVALID_PROVIDER');
      const account = body.provider === 'github'
        ? validateGithubAccount(body.account)
        : validateProviderAccount(body.provider, body.account);
      if (typeof providers.removeProviderAccount !== 'function') {
        throwAdmin('GITHUB_ACCOUNT_MANAGER_UNAVAILABLE', 503);
      }
      const removed = await providers.removeProviderAccount(
        body.provider,
        account,
        AbortSignal.timeout(20_000),
      );
      accountCache.clear();
      for (const cacheKey of [...modelCache.keys()]) {
        if (cacheKey === body.provider || cacheKey.startsWith(`${body.provider}:`) || cacheKey.startsWith('unified:')) {
          modelCache.delete(cacheKey);
        }
      }
      providerChecks.delete(body.provider);
      return { outcome: 'success', provider: body.provider, account: removed };
    }
    if (id === 'accounts.status' || id === 'accounts.cancel') {
      const { provider } = body;
      if (!definitionById.has(provider)) throwAdmin('INVALID_PROVIDER');
      const login = id === 'accounts.status' ? providers.providerLoginStatus(provider) : providers.cancelProviderLogin(provider);
      return login || { status: 'idle', providerId: provider };
    }
    if (id === 'legacy.github.list') return providers.githubAccountList(AbortSignal.timeout(20_000), force);
    if (id === 'legacy.github.default') {
      if (body.confirm !== true) throwAdmin('GITHUB_ACCOUNT_CONFIRMATION_REQUIRED', 409);
      const account = validateGithubAccount(body.account);
      const selected = await providers.setGithubDefaultAccount(account, AbortSignal.timeout(15_000));
      for (const key of accountCache.keys()) {
        if (key.startsWith('copilot-quota:')
          || key.startsWith('billing-scopes:')
          || key.startsWith('billing:')) accountCache.delete(key);
      }
      return { outcome: 'success', defaultAccount: selected };
    }
    if (id === 'legacy.github.login') {
      if (body.confirm !== true) throwAdmin('GITHUB_ACCOUNT_LOGIN_CONFIRMATION_REQUIRED', 409);
      return providers.startGithubLogin(AbortSignal.timeout(20_000));
    }
    if (id === 'legacy.github.status') return providers.githubLoginStatus() || { status: 'idle' };
    if (id === 'legacy.github.cancel') return providers.cancelGithubLogin() || { status: 'idle' };
    if (id === 'models.list') return queryModels(runtime, body.provider, body.account || undefined, force);
    if (id === 'logs.list') {
      const requestedId = body.requestId || '';
      const requestedLimit = Number(body.limit || 150);
      if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 500) {
        throwAdmin('INVALID_LOG_LIMIT');
      }
      const value = await mergedAudit(requestedId ? MAX_USAGE_RECORDS : requestedLimit);
      const merged = value.records.slice(-requestedLimit).map(diagnosticRecord);
      if (requestedId) {
        const matched = value.records.findLast(record => record.id === requestedId) || null;
        return {
          object: 'list',
          data: merged,
          requestedId,
          matched: matched && diagnosticRecord(matched),
          notFoundReason: matched ? null : 'ROTATED_OR_MISSING',
          malformed: value.malformed,
          source: value.source,
        };
      }
      return { object: 'list', data: merged, malformed: value.malformed, source: value.source };
    }
    if (id === 'usage.summary') {
      const range = body.range || '24h';
      if (!['1h', '24h', '7d', '30d'].includes(range)) throwAdmin('INVALID_USAGE_RANGE');
      const { account, provider } = body;
      const loaded = await usageRecords();
      const selected = record => (!provider || record.provider === provider)
        && (!account || (record.providerAccount || record.githubAccount) === account);
      const trendModel = body.trendModel || '';
      if (trendModel.length > 200) throwAdmin('INVALID_MODEL');
      const now = Date.now();
      const summary = summarizeInferenceUsage(loaded.records.filter(selected), range, now, trendModel);
      const since = Date.parse(summary.since);
      return {
        ...summary,
        historyWindow: loaded.windowFor(row => selected(row) && isInferenceInRange(row, since, now)),
      };
    }
    if (id === 'usage.history') {
      const days = Number(body.days || 90);
      if (!Number.isInteger(days) || days < 1 || days > 365) throwAdmin('INVALID_HISTORY_DAYS');
      const loaded = await usageRecords();
      return syncAndReadUsageHistory(directory, loaded.records, { days });
    }
    if (id === 'usage.settings') {
      if (body.confirm !== true) throwAdmin('USAGE_HISTORY_CONFIRMATION_REQUIRED', 409);
      return updateUsageHistorySettings(directory, {
        enabled: body.enabled,
        retentionDays: body.retentionDays,
        maxBytes: body.maxBytes,
      });
    }
    if (id === 'usage.clear') {
      if (body.confirm !== true) throwAdmin('USAGE_HISTORY_CONFIRMATION_REQUIRED', 409);
      return clearUsageHistory(directory);
    }
    if (id === 'health') return (await state(runtime)).health;
    if (id === 'quota' || id === 'billing.scopes') {
      const account = body.account || undefined;
      const provider = body.provider || 'github';
      const resolved = await resolveUsageAccount(
        provider,
        account,
        AbortSignal.timeout(15_000),
      );
      if (id === 'quota') return cachedAccountCall(
        `copilot-quota:${provider}:${resolved}`,
        3 * 60_000,
        () => accountUsage.quota(resolved, AbortSignal.timeout(15_000), provider),
        force,
      );
      return cachedAccountCall(
        `billing-scopes:${provider}:${resolved}`,
        15 * 60_000,
        () => accountUsage.billingScopes(resolved, AbortSignal.timeout(15_000), provider),
        force,
      );
    }
    if (id === 'billing.show') {
      const now = new Date();
      const scope = body.scope || 'user';
      const account = body.account;
      const githubAccount = body.githubAccount || undefined;
      const provider = body.provider || 'github';
      const year = Number(body.year || now.getFullYear());
      const month = Number(body.month || now.getMonth() + 1);
      if (!account) throwAdmin('BILLING_ACCOUNT_REQUIRED');
      if (!['user', 'organization'].includes(scope)) throwAdmin('INVALID_BILLING_SCOPE');
      if (!/^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,98}[A-Za-z0-9])?$/.test(account)
        || account.length > 100) throwAdmin('INVALID_BILLING_ACCOUNT');
      if (!Number.isInteger(year) || year < 2024 || year > 2100
        || !Number.isInteger(month) || month < 1 || month > 12) {
        throwAdmin('INVALID_BILLING_PERIOD');
      }
      const resolved = await resolveUsageAccount(
        provider,
        githubAccount,
        AbortSignal.timeout(15_000),
      );
      const key = `billing:${provider}:${resolved}:${scope}:${account}:${year}:${month}`;
      return cachedAccountCall(
        key,
        15 * 60_000,
        () => accountUsage.billing(
          { scope, account, year, month, githubAccount: resolved, providerId: provider },
          AbortSignal.timeout(30_000),
        ),
        force,
      );
    }
    if (id === 'models.test') return smoke(runtime, body);
    if (id === 'legacy.configure.preview') return previewClientConfiguration(runtime, body);
    if (id === 'legacy.configure') {
      await initializeHub(runtime);
      return clientOperation(body.client, async () => {
        const configured = await configureClient(runtime, body);
        await hub.membership(configured.client, true, configured.lifecycle);
        return configured;
      });
    }
    if (id === 'legacy.antigravity.preview') return antigravity.preview(runtime, body);
    if (id === 'legacy.antigravity.configure') {
      await initializeHub(runtime);
      const client = `antigravity-${body.client}`;
      return clientOperation(client, async () => {
        if (body.client === 'app' && body.confirm === true) await observeBeforeWrite(runtime, client);
        const result = await antigravity.configure(runtime, body);
        await hub.membership(client, true, result);
        return result;
      });
    }
    if (id === 'clients.vscode.models') {
      const { summary } = await vscodePlan(runtime, body, force);
      return summary;
    }
    if (id === 'clients.vscode.configure' && !Object.hasOwn(body, 'planId')) return applyVSCode(runtime, body);
    if (id === 'clients.verify') {
      const { client, confirm, supplier } = body;
      if (confirm !== true) throwAdmin('CONFIGURATION_CONFIRMATION_REQUIRED', 409);
      if (client !== 'vscode') throwAdmin('CLIENT_CONFIGURATION_NOT_FOUND', 409);
      await verifyDesktop(runtime, client, supplier);
      await initializeHub(runtime);
      return { members: await hub.membership(client, true) };
    }
    if (id.startsWith('remote.')) {
      if (!remoteManager) throwAdmin('REMOTE_ACCESS_UNAVAILABLE', 503);
      if (id === 'remote.status') return remoteManager.status();
      if (id === 'remote.keys.list') return { keys: remoteManager.listKeys() };
      if (body.confirm !== true) throwAdmin('REMOTE_CONFIRMATION_REQUIRED', 409);
      if (id === 'remote.config.set') return remoteManager.updateConfig(body);
      if (id === 'remote.keys.revoke') return { key: await remoteManager.revokeKey(body.keyId) };
      if (!localControl) {
        throwAdmin('REMOTE_KEY_LOCAL_CONTROL_ONLY', 403,
          'Remote API keys can only be created or rotated via the local Camp CLI or desktop app, never over HTTP.');
      }
      if (id === 'remote.keys.create') {
        const created = await remoteManager.createKey(body);
        const status = remoteManager.status();
        return {
          ...created,
          endpoint: status.publicUrl ? {
            baseUrl: `${status.publicUrl}/v1`,
            anthropicBaseUrl: status.publicUrl,
          } : null,
        };
      }
      if (id === 'remote.keys.rotate') return remoteManager.rotateKey(body.keyId);
    }
    await initializeHub(runtime);
    if (id === 'clients.shortcuts') return shortcuts(runtime, force);
    if (id === 'clients.insights') return clientInsights(runtime);
    if (id === 'clients.catalog') return hub.catalog(body);
    if (id === 'clients.inspect') return hub.inspect(body.client);
    if (id === 'clients.run') {
      if (body.confirm !== true) throwAdmin('CONFIGURATION_CONFIRMATION_REQUIRED', 409);
      return clientOperation(body.client, () => hub.runClient(body.client, body.action,
        client => antigravity.launchSaved(runtime, client, body.target), target => verifyDesktop(runtime, target)));
    }
    if (id === 'clients.preview') return plans.remember((await connectionPlan(runtime, body)).summary);
    if (id === 'clients.connect' || id === 'clients.vscode.configure') {
      const submitted = id === 'clients.vscode.configure' ? { ...body, client: 'vscode' } : body;
      const target = Object.hasOwn(submitted, 'planId') ? plans.consume(submitted) : submitted;
      if (target.client === 'vscode' && body.planId) {
        if (target.action === 'install') return { job: await hub.start(target) };
        return applyVSCode(runtime, target);
      }
      return connect(runtime, target);
    }
    if (id === 'clients.remove') {
      if (body.confirm !== true) throwAdmin('CONFIGURATION_CONFIRMATION_REQUIRED', 409);
      return { members: await clientOperation(body.client, () => hub.membership(body.client, false)) };
    }
    if (id === 'clients.install.preview') return hub.plan(body.client);
    if (id === 'clients.install') return hub.start(body);
    if (id === 'clients.updates.check') return hub.checkUpdates({ force: body.force === true, clientId: body.client });
    if (id === 'clients.upgrade.preview') return hub.upgradePlan(body.client);
    if (id === 'clients.upgrade') {
      return clientOperation(body.client, () => hub.startUpgrade(body, {
        quitApp: async () => {
          const item = await hub.inspect(body.client);
          if (!item.installation.running) return;
          if (clientHubOptions?.quit) {
            await clientHubOptions.quit(body.client, item.installation);
            return;
          }
          if (platform === 'win32') {
            await quitWindowsApp(item.installation);
            return;
          }
          if (platform === 'darwin') {
            const def = CLIENT_REGISTRY.find(entry => entry.id === body.client);
            if (!def?.bundle) throwAdmin('CLIENT_OPEN_UNAVAILABLE', 409);
            const exec = promisify(execFile);
            await exec('/usr/bin/osascript', ['-e', `tell application id "${def.bundle}" to quit`], { timeout: 5000 });
            for (let attempt = 0; attempt < 24; attempt++) {
              await new Promise(resolve => setTimeout(resolve, 250));
              const latest = await hub.inspect(body.client);
              if (!latest.installation.running) return;
            }
            throwAdmin('CLIENT_QUIT_TIMEOUT', 409);
          }
        },
        startApp: async () => {
          const def = CLIENT_REGISTRY.find(entry => entry.id === body.client);
          if (!def) return { outcome: 'launch_failed', code: 'CLIENT_OPEN_FAILED' };
          const latest = (await hub.inspect(body.client)).installation;
          const issue = lifecycleIssue(latest, 'start');
          if (issue) return { outcome: 'launch_failed', code: issue };
          try {
            const opener = clientHubOptions?.open ?? openDesktop;
            await opener(def, { home, platform, env, running: false, expected: latest, verified: true });
            void hub.inspect(body.client).catch(() => {});
            return { outcome: 'started' };
          } catch (error) {
            return { outcome: 'launch_failed', code: error instanceof ProxyError ? error.code : 'CLIENT_OPEN_FAILED' };
          }
        },
      }));
    }
    if (id === 'jobs.list') return { data: [hub.currentJob()].filter(Boolean) };
    if (id === 'jobs.show' || id === 'jobs.cancel') return hub.job(body.jobId, id === 'jobs.cancel');
    if (id === 'clients.restart') {
      if (body.confirm !== true) throwAdmin('CLIENT_RESTART_CONFIRMATION_REQUIRED', 409);
      if (!['codex', 'claude'].includes(body.client)) throwAdmin('INVALID_CLIENT');
      return clientOperation(body.client, async () => {
        await verifyDesktop(runtime, body.client);
        const item = await hub.inspect(body.client);
        if (!item.added) throwAdmin('CLIENT_CONFIGURATION_NOT_FOUND', 409);
        const lifecycle = desktopLifecycle(item.installation);
        if (lifecycle.issue) throwAdmin(lifecycle.issue, 409);
        if (lifecycle.action !== 'restart' || body.revision !== lifecycle.revision) throwAdmin('CLIENT_STATE_CHANGED', 409);
        const execution = await applyDesktopLifecycle(body.client, 'restart', item.installation);
        await hub.membership(body.client, true, execution);
        return execution;
      });
    }
    if (id === 'clients.backups') {
      const client = configClientId(body.client);
      const listed = await listClientBackups({ client, home, platform, env, directory });
      return {
        client: listed.client,
        targetPath: displayPath(listed.targetRawPath, home),
        currentHash: listed.currentHash,
        backups: listed.backups,
      };
    }
    if (id === 'clients.restore.preview') {
      const preview = await previewClientRestore({
        client: configClientId(body.client),
        backupId: body.backupId,
        directory,
        home,
        platform,
        env,
      });
      return {
        outcome: 'preview',
        client: preview.client,
        backupId: preview.backupId,
        targetPath: displayPath(preview.targetRawPath, home),
        currentHash: preview.currentHash,
        backupHash: preview.backupHash,
        diffPreview: preview.diffPreview,
        note: preview.note,
      };
    }
    if (id === 'clients.restore') {
      if (body.confirm !== true) throwAdmin('RESTORE_CONFIRMATION_REQUIRED', 409);
      const client = configClientId(body.client);
      const restored = await clientOperation(client, async () => {
        await observeBeforeWrite(runtime, client);
        return restoreClientBackup({
          client,
          backupId: body.backupId,
          directory,
          expectedCurrentHash: body.expectedCurrentHash,
          expectedBackupHash: body.expectedBackupHash,
          home,
          platform,
          env,
        });
      });
      return {
        outcome: 'success',
        client: restored.client,
        backupId: restored.backupId,
        restoredPath: displayPath(restored.restoredPath, home),
        safetyBackupCreated: restored.safetyBackupCreated,
      };
    }
    throwAdmin('ADMIN_ROUTE_NOT_FOUND', 404);
  };

  let updateInitialTimer = null;
  let updateMonitorTimer = null;
  if (directory && home === homedir() && clientHubOptions?.monitorUpdates !== false) {
    const runMonitor = () => {
      if (hub.members().length) void hub.checkUpdates({ force: false }).catch(() => {});
    };
    updateInitialTimer = setTimeout(runMonitor, 60_000);
    updateInitialTimer.unref?.();
    updateMonitorTimer = setInterval(runMonitor, 6 * 60 * 60_000);
    updateMonitorTimer.unref?.();
  }

  return {
    withSyncLock: (client, sync) => clientOperation(client, sync, true),
    async validateClients(url) {
      const inspection = await inspectLocalClients({ url });
      const sessions = await antigravity.state();
      if (inspection.clients.some(item => item.error) || sessions.some(item => item.error)) {
        throw new ProxyError('RUNTIME_CLIENTS_FAILED', 409);
      }
      try { await hub.validateState(); }
      catch (error) {
        if (error.code !== 'CLIENT_HUB_UNREADABLE') throw error;
        throw new ProxyError('RUNTIME_CLIENTS_FAILED', 409);
      }
    },
    activity() {
      const job = hub.currentJob();
      const installing = Boolean(job && !['completed', 'cancelled', 'failed'].includes(job.phase));
      const authorizing = definitions.some(provider =>
        ['starting', 'waiting'].includes(providers.providerLoginStatus?.(provider.id)?.status));
      return { installing, authorizing, job, changingClients: connecting.size };
    },
    invoke(id, input, runtime) {
      const operation = controlOperation(id, input);
      const args = operation.method === 'GET' ? Object.fromEntries(new URLSearchParams(
        Object.entries(input).filter(([, value]) => value != null))) : input;
      // Only authenticated local commands have already obtained confirmation outside the browser.
      return execute(operation, args, runtime, true);
    },
    close: () => {
      if (updateInitialTimer) clearTimeout(updateInitialTimer);
      if (updateMonitorTimer) clearInterval(updateMonitorTimer);
      return Promise.all([antigravity.close(), hub.close()]);
    },
    async beforeCodexSync(url) {
      await initializeHub({ url });
      await observeBeforeWrite({ url }, 'codex');
    },
    record(record) {
      remember(record);
    },
    async handle(req, res, runtime) {
      if (req.headers.host !== runtime.authority) {
        failure(res, 403, 'INVALID_ORIGIN', '请求未通过本机来源校验。');
        return;
      }
      const origin = requestOrigin(runtime.authority);
      const suppliedOrigin = req.headers.origin;
      if (suppliedOrigin && suppliedOrigin !== origin) {
        failure(res, 403, 'INVALID_ORIGIN', '请求未通过本机来源校验。');
        return;
      }
      let requestUrl;
      try { requestUrl = new URL(req.url, origin); }
      catch { failure(res, 400, 'INVALID_ADMIN_URL'); return; }
      try {
        const asset = STATIC_ASSETS.get(requestUrl.pathname);
        if (asset) {
          if (req.method !== 'GET') throwAdmin('ADMIN_METHOD_NOT_ALLOWED', 405);
          if (requestUrl.pathname === '/admin' || requestUrl.pathname === '/admin/') {
            if (!validSession(req)) issueSession(res);
          }
          const data = await readFile(new URL(asset[0], import.meta.url));
          send(res, 200, asset[1], data);
          return;
        }
        if (!requestUrl.pathname.startsWith('/admin/api/')) {
          throwAdmin('ADMIN_ROUTE_NOT_FOUND', 404);
        }
        if (!validSession(req)) throwAdmin('ADMIN_SESSION_REQUIRED', 401);
        if (['POST', 'DELETE'].includes(req.method) && suppliedOrigin !== origin) {
          throwAdmin('ADMIN_CSRF_ORIGIN_REQUIRED', 403);
        }
        if (req.method === 'POST' && !req.headers['content-type']?.startsWith('application/json')) {
          throwAdmin('ADMIN_JSON_CONTENT_TYPE_REQUIRED', 415);
        }
        if (req.headers['sec-fetch-site'] === 'cross-site') throwAdmin('INVALID_ADMIN_ORIGIN', 403);
        const { operation, params } = portalOperation(req.method, requestUrl.pathname);
        const input = req.method === 'POST' && operation.id !== 'jobs.cancel'
          ? await requestJson(req) : Object.fromEntries(requestUrl.searchParams);
        if (operation.id === 'clients.remove') input.confirm = requestUrl.searchParams.get('confirm') === 'true';
        const value = await execute(operation, { ...input, ...params }, runtime);
        const accepted = ['accounts.login', 'legacy.github.login', 'clients.install', 'clients.upgrade'].includes(operation.id)
          || (['clients.connect', 'clients.vscode.configure'].includes(operation.id) && value.job);
        reply(res, accepted ? 202 : 200, value);
      } catch (error) {
        if (res.headersSent) {
          res.destroy();
          return;
        }
        const code = error instanceof ProxyError ? error.code : 'ADMIN_OPERATION_FAILED';
        const status = error instanceof ProxyError ? error.status : 500;
        if (!(error instanceof ProxyError)) {
          process.stderr.write('ADMIN_OPERATION_FAILED\n');
        }
        failure(res, status, code, {
          ADMIN_SESSION_REQUIRED: '管理会话已过期，请刷新页面。',
          INVALID_ADMIN_ORIGIN: '仅允许来自本机控制台的请求。',
          ADMIN_CSRF_ORIGIN_REQUIRED: '缺少同源请求标识。',
          M365_PROVIDER_DISABLED: '当前平台不支持 M365 Copilot。',
          GITHUB_LOGIN_REQUIRED: 'GitHub Copilot 尚未通过 gh 登录。',
          M365_LOGIN_REQUIRED: '请先在 Windows 上通过 CLI 完成 M365 登录。',
          MODEL_NOT_FOUND: '所选模型不在实时目录中。',
          MODEL_WIRE_NOT_SUPPORTED: '所选模型不支持该协议。',
          INCOMPLETE_MODEL_CATALOG: '模型目录不完整或处于陈旧缓存状态，为保护现有客户端配置已取消写入，请先刷新确认目录完整后再重试。',
          CONFIG_FILE_CHANGED_SINCE_PREVIEW: '目标配置文件在预览后已被外部修改，请重新预览最新差异后再写入。',
          CONFIG_TARGET_CHANGED_SINCE_PREVIEW: '目标或模型目录已变化，请重新预览。',
          CONFIG_PREVIEW_REQUIRED: '写入前请先预览当前目标。',
          CLIENT_RESTART_CONFIRMATION_REQUIRED: '请先确认重启客户端应用。',
          RESTORE_CONFIRMATION_REQUIRED: '请先确认恢复备份配置。',
          RESTORE_PREVIEW_REQUIRED: '请重新预览当前文件和备份后再确认。',
          UNSUPPORTED_RESTORE_FORMAT: '不能可靠识别受管配置，请手动核对备份。',
          UNMANAGED_BACKUP: '这不是网关受管配置，请手动核对备份。',
          CLAUDE_RESTORE_PROFILE_UNAVAILABLE: '原配置项已不存在或当前配置库不支持切换。',
          BACKUP_NOT_FOUND: '未找到指定的备份文件。',
          INVALID_BACKUP_ID: '无效的备份文件名。',
          USAGE_HISTORY_CONFIRMATION_REQUIRED: '请确认变更本机长期用量设置。',
          VSCODE_MANUAL_SECRET_REQUIRED: 'VS Code 密钥必须通过原生 Secret Storage 配置。',
          COPILOT_QUOTA_HTTP_401: 'GitHub 凭据已失效，请重新登录 gh。',
          COPILOT_QUOTA_HTTP_403: '当前 GitHub 账户不能读取 Copilot 周期额度。',
          BILLING_USER_HTTP_401: 'GitHub 凭据已失效，请重新登录 gh。',
          BILLING_USER_HTTP_403: '当前凭据不能读取 GitHub 账单账户。',
          GITHUB_ACCOUNT_LOGIN_CONFIRMATION_REQUIRED: '请先确认发起 GitHub 设备登录。',
          GITHUB_ACCOUNT_MANAGER_UNAVAILABLE: '当前测试实例不支持交互式 GitHub 登录。',
          GITHUB_CLI_NOT_FOUND: '未找到 gh，请先安装 GitHub CLI。',
          GITHUB_ACCOUNT_NOT_FOUND: '该账户未出现在 gh 的已登录账户中。',
          GITHUB_ACCOUNT_UNAVAILABLE: '该 GitHub 凭据当前不可用。',
          PROVIDER_ACCOUNT_REMOVE_CONFIRMATION_REQUIRED: '请先确认删除该账户。',
          GITHUB_ACCOUNT_REMOVE_FAILED: '无法从本机 gh 凭据中移除该账户。',
        }[code] || code, { requestId: error?.requestId, phase: error?.phase });
      }
    },
  };
}
