import { readFile, mkdir, copyFile, chmod, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { writePrivate, ProxyError } from './state.mjs';
import { validateGithubAccount } from './githubAccounts.mjs';
import { isAntigravityModelId, supportsClaudeMapping, supportsClaudeMessages, supportsCodexResponses, supportsWire, wireForEndpoint } from './capabilities.mjs';
import { claudeCatalogMapping, claudeCatalogSlots, claudeMapping, claudeSlots } from './packages/core/claude-mapping.mjs';
import { isProviderId, validateProviderAccount } from './providerRegistry.mjs';
import {
  catalogPageError,
  decideCodexSync,
  decideVSCodeSync,
  normalizeCatalogForSync,
} from './clientSync.mjs';

export { normalizeCatalogForSync };

export async function backup(path) {
  for (let stamp = Date.now(); ; stamp++) {
    const target = `${path}.backup-${stamp}`;
    try {
      if (process.platform === 'win32') {
        await writePrivate(target, await readFile(path), { exclusive: true });
      } else {
        await copyFile(path, target, constants.COPYFILE_EXCL);
        await chmod(target, 0o600);
      }
    } catch (error) {
      if (error.code === 'EEXIST') continue;
      if (error.code === 'ENOENT') return undefined;
      throw error;
    }
    return target;
  }
}

function selectedAccount(provider, providerAccount, githubAccount) {
  const account = providerAccount || githubAccount;
  if (!account) return null;
  if (provider === 'github') return validateGithubAccount(account);
  if (isProviderId(provider)) return validateProviderAccount(provider, account);
  throw new ProxyError('INVALID_PROVIDER', 400);
}

export function scopedBase(url, provider, account, suffix = '/v1') {
  if (provider === 'unified') return `${url}${suffix === '/v1' ? '/v1' : ''}`;
  if (account) {
    if (provider === 'github') {
      return `${url}/github/accounts/${encodeURIComponent(account)}${suffix}`;
    }
    return `${url}/providers/${provider}/accounts/${encodeURIComponent(account)}${suffix}`;
  }
  return isProviderId(provider) && provider !== 'm365'
    ? `${url}/providers/${provider}${suffix}`
    : `${url}/${provider}${suffix}`;
}

const CODEX_REASONING_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);

export function buildCodexModelCatalog(models, provider) {
  const entries = (Array.isArray(models) ? models : []).filter(model =>
    typeof model?.id === 'string'
    && (!model.isDefaultAlias || provider !== 'unified')
    && supportsCodexResponses(model));
  return {
    models: entries.map((model, index) => {
      const baseName = model.display_name || model.name || model.catalogModelId || model.id;
      const displayName = provider === 'unified' && model.groupLabel
        ? `${baseName} (${model.groupLabel})`
        : baseName;
      const zhipu = (provider === 'unified' ? model.provider : provider) === 'zhipu';
      const efforts = Array.isArray(model.capabilities?.supports?.reasoning_effort)
        ? model.capabilities.supports.reasoning_effort
          .filter(value => CODEX_REASONING_EFFORTS.has(value) || (zhipu && value === 'max'))
          .map(effort => ({ effort, description: effort }))
        : [];
      const contextWindow = model.capabilities?.limits?.max_context_window_tokens;
      const recommended = zhipu && model.capabilities?.limits?.recommended_context_window_tokens;
      return {
        slug: model.id,
        display_name: displayName,
        description: model.id,
        supported_reasoning_levels: efforts,
        ...(zhipu && efforts.some(item => item.effort === 'max') ? { default_reasoning_level: 'max' } : {}),
        supports_reasoning_summaries: efforts.length > 0,
        shell_type: 'unified_exec',
        visibility: 'list',
        supported_in_api: true,
        priority: index + 1,
        base_instructions: '',
        support_verbosity: false,
        truncation_policy: { mode: 'tokens', limit: 10000 },
        supports_parallel_tool_calls: Boolean(model.capabilities?.supports?.parallel_tool_calls),
        experimental_supported_tools: [],
        ...(Number.isFinite(recommended) ? { context_window: recommended, max_context_window: contextWindow }
          : Number.isFinite(contextWindow) ? { context_window: contextWindow } : {}),
        input_modalities: model.capabilities?.supports?.vision ? ['text', 'image'] : ['text'],
      };
    }),
  };
}

function upsertTomlSection(rest, header, section) {
  const escaped = header.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(^|\\r?\\n)${escaped}(?=\\r?\\n|$)`);
  const match = pattern.exec(rest);
  const block = section.trim();
  if (!match) return rest.trim() ? `${rest.trimEnd()}\n\n${block}\n` : `${block}\n`;
  const start = match.index + match[1].length;
  const next = rest.indexOf('\n[', start + header.length);
  const before = rest.slice(0, start).trimEnd();
  const after = next < 0 ? '' : rest.slice(next + 1).trimStart();
  return [before, block, after].filter(Boolean).join('\n\n') + '\n';
}

export async function configureCodex({
  key, url, provider, model, home = homedir(), githubAccount, providerAccount, catalog,
}) {
  const account = selectedAccount(provider, providerAccount, githubAccount);
  const directory = join(home, '.codex');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'config.toml');
  let text = '';
  try { text = await readFile(path, 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const accountSuffix = account
    ? `_${account.toLowerCase().replace(/[^a-z0-9_]/g, '_')}`
    : '';
  const providerName = provider.toLowerCase().replace(/[^a-z0-9_]/g, '_');
  const name = `copilot_local_${providerName}${accountSuffix}`;
  let catalogPath;
  if (Array.isArray(catalog)) {
    const built = buildCodexModelCatalog(catalog, provider);
    if (built.models.length) {
      catalogPath = join(directory, `rockfox-${name}-models.json`);
      await writePrivate(catalogPath, `${JSON.stringify(built, null, 2)}\n`);
    }
  }
  const boundary = text.search(/^\s*\[/m);
  let top = boundary < 0 ? text : text.slice(0, boundary);
  const rest = boundary < 0 ? '' : text.slice(boundary);
  const fields = [['model_provider', name], ['model', model]];
  if (catalogPath) fields.push(['model_catalog_json', catalogPath]);
  for (const [field, value] of fields) {
    const pattern = new RegExp(`^${field}\\s*=.*$`, 'm');
    const line = `${field} = ${JSON.stringify(value)}`;
    top = pattern.test(top) ? top.replace(pattern, line) : `${line}\n${top}`;
  }
  const displayName = account
    ? `Local Copilot (${provider}/${account})`
    : provider === 'unified' ? 'Local Copilot (unified)'
      : `Local Copilot (${provider})`;
  const header = `[model_providers.${name}]`;
  const section = `${header}\nname = ${JSON.stringify(displayName)}\n`
    + `base_url = ${JSON.stringify(scopedBase(url, provider, account))}\n`
    + 'wire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\n'
    + `http_headers = { Authorization = ${JSON.stringify(`Bearer ${key}`)} }\n`;
  const updatedRest = upsertTomlSection(rest, header, section);
  const saved = await backup(path);
  await writePrivate(path, `${top.trimEnd()}\n\n${updatedRest}`);
  return { path, backup: saved, ...(catalogPath ? { catalogPath } : {}) };
}

export function claudeExportPath(directory, provider, account) {
  const suffix = account
    ? `-${account.toLowerCase().replace(/[^a-z0-9_]/g, '_')}`
    : '';
  return join(directory, `claude-${provider}${suffix}-gateway.json`);
}

export const CLAUDE_MODEL_LIMIT = 200;

export function claudeInferenceModels(catalog = []) {
  const eligible = catalog.filter(supportsClaudeMessages);
  // Desktop hides unrecognized IDs during discovery. In a mixed catalog the explicit list
  // replaces discovery, so it must include the other eligible models and exact account IDs too.
  if (eligible.every(model => /^claude-/i.test(model.catalogModelId || model.id))) return null;
  if (eligible.length > CLAUDE_MODEL_LIMIT) throw new ProxyError('CLAUDE_TOO_MANY_MODELS', 409);
  const ids = eligible.map(model => model.id);
  // Desktop probes the first ID on sign-in. Prefer Agnes's recommended Flash
  // within that same account; never change the leading provider or retry a 403.
  const first = eligible[0];
  if ((first.provider || first.owned_by) === 'agnes') {
    const flash = first.providerAccount ? `agnes/${first.providerAccount}/agnes-3.0-flash` : 'agnes-3.0-flash';
    const index = ids.indexOf(flash);
    if (index > 0) ids.unshift(...ids.splice(index, 1));
  }
  return ids;
}

function resolveClaudeMapping(provider, account, catalog, model) {
  if (model) return claudeMapping(provider, account, model);
  if (Array.isArray(catalog) && catalog.some(item =>
    (provider !== 'unified' || !item.isDefaultAlias) && supportsClaudeMapping(item, provider))) {
    return claudeCatalogMapping(provider, account);
  }
  return null;
}

function claudeProfile(endpoint, key, catalog, mapped = null, provider = 'unified') {
  if (mapped) {
    return {
      inferenceProvider: 'gateway',
      inferenceGatewayBaseUrl: endpoint,
      inferenceGatewayApiKey: key,
      inferenceGatewayAuthScheme: 'bearer',
      modelDiscoveryEnabled: false,
      toolSearchEnabled: false,
      inferenceModels: mapped.mode === 'catalog' ? claudeCatalogSlots(catalog, provider) : claudeSlots(mapped.raw),
    };
  }
  const inferenceModels = claudeInferenceModels(catalog);
  return {
    inferenceProvider: 'gateway',
    inferenceGatewayBaseUrl: endpoint,
    inferenceGatewayApiKey: key,
    inferenceGatewayAuthScheme: 'bearer',
    modelDiscoveryEnabled: !inferenceModels,
    ...(inferenceModels && { inferenceModels }),
  };
}

export async function exportClaude({
  directory, key, url, provider, githubAccount, providerAccount, catalog, model = null,
}) {
  const account = selectedAccount(provider, providerAccount, githubAccount);
  const path = claudeExportPath(directory, provider, account);
  const mapped = resolveClaudeMapping(provider, account, catalog, model);
  const endpoint = mapped ? `${url}${mapped.path}` : scopedBase(url, provider, account, '/claude');
  const profile = claudeProfile(endpoint, key, catalog, mapped, provider);
  const saved = await backup(path);
  await writePrivate(path, JSON.stringify(profile, null, 2));
  return { path, backup: saved };
}

export function configureClaudePath(home, platform = process.platform, env = process.env) {
  if (platform === 'linux') return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'Claude-3p', 'configLibrary');
  return platform === 'win32'
    ? join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Claude-3p', 'configLibrary')
    : join(home, 'Library', 'Application Support', 'Claude-3p', 'configLibrary');
}

export function claudeCodeSettingsPath(home = homedir()) {
  return join(home, '.claude', 'settings.json');
}

function readClaudeCodeSettings(text) {
  if (!text.trim()) return {};
  let parsed;
  try { parsed = JSON.parse(text); }
  catch { throw new ProxyError('INVALID_CLAUDE_CODE_SETTINGS', 409); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ProxyError('INVALID_CLAUDE_CODE_SETTINGS', 409);
  }
  if (parsed.env !== undefined && (!parsed.env || typeof parsed.env !== 'object' || Array.isArray(parsed.env))) {
    throw new ProxyError('INVALID_CLAUDE_CODE_SETTINGS', 409);
  }
  return parsed;
}

export async function configureClaudeCode({
  key, url, provider, model = null, home = homedir(), githubAccount, providerAccount,
}) {
  const account = selectedAccount(provider, providerAccount, githubAccount);
  const settingsPath = claudeCodeSettingsPath(home);
  await mkdir(join(home, '.claude'), { recursive: true, mode: 0o700 });
  let existing = {};
  try { existing = readClaudeCodeSettings(await readFile(settingsPath, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const endpoint = scopedBase(url, provider, account, '/claude');
  const nextEnv = { ...(existing.env || {}) };
  delete nextEnv.ANTHROPIC_API_KEY;
  nextEnv.ANTHROPIC_BASE_URL = endpoint;
  nextEnv.ANTHROPIC_AUTH_TOKEN = key;
  if (model) nextEnv.ANTHROPIC_MODEL = model;
  else delete nextEnv.ANTHROPIC_MODEL;
  const saved = await backup(settingsPath);
  await writePrivate(settingsPath, `${JSON.stringify({ ...existing, env: nextEnv }, null, 2)}\n`);
  return { path: settingsPath, backup: saved };
}

export function vscodeModelsPath(home, platform, env) {
  const root = platform === 'win32' ? env.APPDATA || join(home, 'AppData', 'Roaming')
    : platform === 'linux' ? env.XDG_CONFIG_HOME || join(home, '.config') : join(home, 'Library', 'Application Support');
  return join(root, 'Code', 'User', 'chatLanguageModels.json');
}

export async function fileContentHash(path) {
  try {
    const content = await readFile(path);
    return createHash('sha256').update(content).digest('hex').slice(0, 16);
  } catch (error) {
    if (error.code === 'ENOENT') return 'MISSING';
    throw error;
  }
}

export async function planClientConfiguration({
  client, url, provider, model, catalog, directory, home = homedir(),
  platform = process.platform, env = process.env, githubAccount, providerAccount,
}) {
  const account = selectedAccount(provider, providerAccount, githubAccount);
  if (client === 'codex') {
    const codexDir = join(home, '.codex');
    const configPath = join(codexDir, 'config.toml');
    const accountSuffix = account
      ? `_${account.toLowerCase().replace(/[^a-z0-9_]/g, '_')}`
      : '';
    const providerName = provider.toLowerCase().replace(/[^a-z0-9_]/g, '_');
    const name = `copilot_local_${providerName}${accountSuffix}`;
    const catalogPath = join(codexDir, `rockfox-${name}-models.json`);
    const configHash = await fileContentHash(configPath);
    const catalogHash = await fileContentHash(catalogPath);
    const endpoint = scopedBase(url, provider, account);
    const built = Array.isArray(catalog) ? buildCodexModelCatalog(catalog, provider) : { models: [] };
    const displayName = account
      ? `Local Copilot (${provider}/${account})`
      : provider === 'unified' ? 'Local Copilot (unified)' : `Local Copilot (${provider})`;
    const diffPreview = [
      `model_provider = ${JSON.stringify(name)}`,
      `model = ${JSON.stringify(model)}`,
      ...(built.models.length ? [`model_catalog_json = ${JSON.stringify(catalogPath)}`] : []),
      '',
      `[model_providers.${name}]`,
      `name = ${JSON.stringify(displayName)}`,
      `base_url = ${JSON.stringify(endpoint)}`,
      'wire_api = "responses"',
      'requires_openai_auth = false',
      'supports_websockets = false',
      'http_headers = { Authorization = "Bearer <REDACTED>" }',
    ].join('\n');
    return {
      client: 'codex',
      provider,
      providerAccount: account,
      model,
      endpoint,
      canRestart: true,
      compatibilityNote: '适用于 Codex CLI / ChatGPT Codex 自定义 Provider（wire_api = "responses"）；不会泄露本机密钥，写入前自动备份原 config.toml。',
      expectedHashes: {
        config: configHash,
        ...(built.models.length ? { catalog: catalogHash } : {}),
      },
      targetFiles: [
        {
          role: 'config',
          rawPath: configPath,
          action: configHash === 'MISSING' ? 'create' : 'update',
          backupWillBeCreated: configHash !== 'MISSING',
          summary: `绑定模型 ${model} 并指向 ${endpoint}`,
          diffPreview,
        },
        ...(built.models.length ? [{
          role: 'catalog',
          rawPath: catalogPath,
          action: catalogHash === 'MISSING' ? 'create' : 'update',
          backupWillBeCreated: false,
          summary: `写入 ${built.models.length} 个支持 Responses 的模型目录`,
          diffPreview: `{\n  "models": [ /* ${built.models.length} 个支持 /responses 的模型 */ ]\n}`,
        }] : []),
      ],
    };
  }
  if (client === 'claude') {
    const library = configureClaudePath(home, platform, env);
    const metaPath = join(library, '_meta.json');
    let meta = { appliedId: '', entries: [] };
    try { meta = JSON.parse(await readFile(metaPath, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!Array.isArray(meta.entries) || typeof meta.appliedId !== 'string'
      || meta.entries.some(entry => typeof entry?.id !== 'string' || typeof entry.name !== 'string')) {
      throw new ProxyError('INVALID_CLAUDE_CONFIG_LIBRARY', 409);
    }
    if (meta.hybridPointer) throw new ProxyError('CLAUDE_BOOTSTRAP_CONFIGURATION_PRESENT', 409);
    const metaHash = await fileContentHash(metaPath);
    const exportPath = claudeExportPath(directory, provider, account);
    const exportHash = await fileContentHash(exportPath);
    const mapped = resolveClaudeMapping(provider, account, catalog, model);
    const endpoint = mapped ? `${url}${mapped.path}` : scopedBase(url, provider, account, '/claude');
    const profileName = account
      ? `Local Copilot (${provider}/${account})`
      : `Local Copilot (${provider})`;
    const profile = claudeProfile(endpoint, '<REDACTED>', catalog, mapped, provider);
    const diffPreview = JSON.stringify(profile, null, 2);
    return {
      client: 'claude',
      provider,
      providerAccount: account,
      model: mapped?.mode === 'single' ? mapped.model : null,
      endpoint,
      canRestart: true,
      ...(mapped?.mode === 'single'
        ? { mappedModel: mapped.raw, mappedSlots: profile.inferenceModels }
        : mapped?.mode === 'catalog'
          ? { mappedCatalog: true, mappedSlots: profile.inferenceModels }
          : { explicitModelList: Boolean(profile.inferenceModels) }),
      compatibilityNote: mapped?.mode === 'catalog'
        ? `Claude Desktop 兼容模式：将全部 ${profile.inferenceModels.length} 个兼容模型映射为 Anthropic 兼容路由写入模型列表，可在客户端直接切换。目录变化后需重新配置，写入前自动备份。`
        : mapped
          ? (mapped.targetProvider === 'agnes'
            ? `Claude Desktop 兼容模式：将 Sonnet、Opus、Haiku 档位映射到真实模型 ${mapped.model}，经本机 Chat Completions 适配层调用上游。写入前自动备份。`
            : `Claude Desktop 兼容模式：将 Sonnet、Opus、Haiku 档位映射到真实模型 ${mapped.model}，经本机网关直接转发 Messages 请求。写入前自动备份。`)
          : profile.inferenceModels
            ? '将所有兼容 Messages 的模型按真实 ID 写入 Claude Desktop 模型列表。目录变化后请重新配置，写入前自动备份。'
            : 'Claude Desktop 通过 /v1/models 动态发现模型，写入前自动备份 _meta.json。',
      expectedHashes: { meta: metaHash, export: exportHash },
      targetFiles: [
        {
          role: 'export', rawPath: exportPath, action: exportHash === 'MISSING' ? 'create' : 'update',
          backupWillBeCreated: exportHash !== 'MISSING', summary: '保存网关导出配置', diffPreview,
        },
        {
          role: 'profile', rawPath: join(library, '<新 UUID>.json'), action: 'create',
          backupWillBeCreated: false, summary: '新增独立配置文件', diffPreview,
        },
        {
          role: 'meta',
          rawPath: metaPath,
          action: metaHash === 'MISSING' ? 'create' : 'update',
          backupWillBeCreated: metaHash !== 'MISSING',
          summary: `新增配置项 "${profileName}" 并切换 appliedId（保留历史条目）`,
          diffPreview: 'appliedId → 新配置；保留现有 entries',
        },
      ],
    };
  }
  if (client === 'claude-code') {
    const settingsPath = claudeCodeSettingsPath(home);
    try { readClaudeCodeSettings(await readFile(settingsPath, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const settingsHash = await fileContentHash(settingsPath);
    const endpoint = scopedBase(url, provider, account, '/claude');
    const previewEnv = {
      ANTHROPIC_BASE_URL: endpoint,
      ANTHROPIC_AUTH_TOKEN: '<REDACTED>',
      ...(model ? { ANTHROPIC_MODEL: model } : {}),
    };
    const diffPreview = JSON.stringify({ env: previewEnv }, null, 2);
    return {
      client: 'claude-code',
      provider,
      providerAccount: account,
      model: model || null,
      endpoint,
      canRestart: false,
      compatibilityNote: '适用于 Claude Code CLI（~/.claude/settings.json），保留其余配置项与权限设置；写入前自动备份。',
      expectedHashes: { settings: settingsHash },
      targetFiles: [
        {
          role: 'settings',
          rawPath: settingsPath,
          action: settingsHash === 'MISSING' ? 'create' : 'update',
          backupWillBeCreated: settingsHash !== 'MISSING',
          summary: model ? `指向 ${endpoint} 并设置默认模型 ${model}` : `指向 ${endpoint}`,
          diffPreview,
        },
      ],
    };
  }
  throw new ProxyError('INVALID_CLIENT', 400);
}

function codexRestorePlan(current, saved) {
  const split = text => {
    const boundary = text.search(/^[ \t]*\[/m);
    const top = boundary < 0 ? text : text.slice(0, boundary);
    if (/"""|'''/.test(top)) throw new ProxyError('UNSUPPORTED_RESTORE_FORMAT', 409);
    return [top, text.slice(top.length)];
  };
  const [source, sections] = split(saved);
  let [top, rest] = split(current);
  const lines = [];
  let provider;
  for (const field of ['model_provider', 'model', 'model_catalog_json']) {
    const pattern = new RegExp(`^[ \\t]*${field}[ \\t]*=.*$`, 'gm');
    const matches = source.match(pattern) || [];
    if (matches.length !== 1 || (top.match(pattern) || []).length > 1) {
      throw new ProxyError('UNSUPPORTED_RESTORE_FORMAT', 409);
    }
    let value;
    try { value = JSON.parse(matches[0].slice(matches[0].indexOf('=') + 1)); }
    catch { throw new ProxyError('UNSUPPORTED_RESTORE_FORMAT', 409); }
    if (typeof value !== 'string' || !value) throw new ProxyError('UNSUPPORTED_RESTORE_FORMAT', 409);
    if (field === 'model_provider') {
      if (!/^copilot_local_[\w-]+$/.test(value)) throw new ProxyError('UNMANAGED_BACKUP', 409);
      provider = value;
    }
    const line = `${field} = ${JSON.stringify(value)}`;
    top = top.match(pattern) ? top.replace(pattern, () => line) : `${line}\n${top}`;
    lines.push(field === 'model_catalog_json' ? `${field} = "<REDACTED>"` : line);
  }
  // Keep existing provider credentials and extensions. Recreate a missing
  // gateway section only from the exact fields emitted by configureCodex.
  const header = `[model_providers.${provider}]`;
  const section = text => text.split(/(?=^[ \t]*\[)/m)
    .find(part => part.split(/\r?\n/, 1)[0].trim() === header);
  if (!section(rest)) {
    const block = section(sections);
    const fields = block?.trim().split(/\r?\n/).slice(1) || [];
    const keys = ['name', 'base_url', 'wire_api', 'requires_openai_auth', 'supports_websockets', 'http_headers'];
    if (fields.length !== keys.length || !keys.every((key, i) => fields[i].startsWith(`${key} = `))) {
      throw new ProxyError('UNSUPPORTED_RESTORE_FORMAT', 409);
    }
    rest += `\n${header}\n${fields.join('\n')}\n`;
  }
  return { content: top + rest, diffPreview: lines.join('\n') };
}

async function claudeRestorePlan(current, saved, dir) {
  let meta, target;
  try {
    meta = JSON.parse(current);
    target = JSON.parse(saved)?.appliedId;
  } catch { throw new ProxyError('INVALID_CLAUDE_CONFIG_LIBRARY', 409); }
  if (meta?.hybridPointer || !Array.isArray(meta?.entries) || typeof target !== 'string'
    || (target && (!/^[\w-]+$/.test(target) || !meta.entries.some(entry => entry.id === target)
      || await fileContentHash(join(dir, `${target}.json`)) === 'MISSING'))) {
    throw new ProxyError('CLAUDE_RESTORE_PROFILE_UNAVAILABLE', 409);
  }
  return { content: JSON.stringify({ ...meta, appliedId: target }, null, 2),
    diffPreview: JSON.stringify({ appliedId: target }, null, 2) };
}

export function antigravitySelection({ provider, account = null, model }) {
  let raw = model;
  if (provider === 'unified') {
    if (account !== null) throw new ProxyError('AMBIGUOUS_PROVIDER_ACCOUNT', 400);
    if (model !== null) {
      const parts = typeof model === 'string' ? model.split('/') : [];
      if (parts.length !== 3 || model.length > 200 || !isProviderId(parts[0])) {
        throw new ProxyError('ANTIGRAVITY_CHAT_MODEL_REQUIRED', 409);
      }
      validateProviderAccount(parts[0], parts[1]);
      raw = parts[2];
    }
  } else {
    if (!isProviderId(provider)) throw new ProxyError('INVALID_PROVIDER', 400);
    validateProviderAccount(provider, account);
  }
  if (raw !== null && !isAntigravityModelId(raw)) {
    throw new ProxyError('ANTIGRAVITY_CHAT_MODEL_REQUIRED', 409);
  }
  return { provider, account, model };
}

function claudeCodeRestorePlan(current, saved) {
  const existing = readClaudeCodeSettings(current || '');
  const backupObj = readClaudeCodeSettings(saved || '');
  const sourceEnv = backupObj.env || {};
  const nextEnv = { ...(existing.env || {}) };
  const previewEnv = {};
  for (const field of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL']) {
    if (typeof sourceEnv[field] === 'string' && sourceEnv[field]) {
      nextEnv[field] = sourceEnv[field];
      previewEnv[field] = field === 'ANTHROPIC_AUTH_TOKEN' ? '<REDACTED>' : sourceEnv[field];
    } else {
      delete nextEnv[field];
    }
  }
  return {
    content: `${JSON.stringify({ ...existing, env: nextEnv }, null, 2)}\n`,
    diffPreview: JSON.stringify({ env: previewEnv }, null, 2),
  };
}

function managedTargetForRestore(client, home, platform, env, directory) {
  if (client === 'antigravity-app' || client === 'antigravity-cli') {
    if (!directory) throw new ProxyError('ADMIN_STATE_DIRECTORY_REQUIRED', 503);
    const name = `${client}.json`;
    return {
      dir: directory,
      targetPath: join(directory, name),
      prefix: `${name}.backup-`,
      pattern: new RegExp(`^${client}\\.json\\.(?:bak|backup-\\d+)$`),
    };
  }
  if (client === 'codex') {
    const dir = join(home, '.codex');
    return {
      dir,
      targetPath: join(dir, 'config.toml'),
      prefix: 'config.toml.backup-',
      pattern: /^config\.toml\.backup-\d+$/,
    };
  }
  if (client === 'claude') {
    const dir = configureClaudePath(home, platform, env);
    return {
      dir,
      targetPath: join(dir, '_meta.json'),
      prefix: '_meta.json.backup-',
      pattern: /^_meta\.json\.backup-\d+$/,
    };
  }
  if (client === 'claude-code') {
    const dir = join(home, '.claude');
    return {
      dir,
      targetPath: join(dir, 'settings.json'),
      prefix: 'settings.json.backup-',
      pattern: /^settings\.json\.backup-\d+$/,
    };
  }
  throw new ProxyError('INVALID_CLIENT', 400);
}

export async function listClientBackups({
  client, home = homedir(), platform = process.platform, env = process.env, directory,
}) {
  const spec = managedTargetForRestore(client, home, platform, env, directory);
  let names = [];
  try {
    names = await readdir(spec.dir);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const backups = [];
  for (const name of names) {
    if (!spec.pattern.test(name)) continue;
    const fullPath = join(spec.dir, name);
    try {
      const info = await stat(fullPath);
      const stamp = Number(name.slice(spec.prefix.length));
      backups.push({
        id: name,
        createdAt: Number.isFinite(stamp) && stamp > 0
          ? new Date(stamp).toISOString()
          : info.mtime.toISOString(),
        sizeBytes: info.size,
      });
    } catch {}
  }
  backups.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return {
    client,
    targetRawPath: spec.targetPath,
    currentHash: await fileContentHash(spec.targetPath),
    backups,
  };
}

async function restorePlan({
  client, backupId, home = homedir(), platform = process.platform, env = process.env, directory,
}) {
  const spec = managedTargetForRestore(client, home, platform, env, directory);
  if (typeof backupId !== 'string' || !spec.pattern.test(backupId)) {
    throw new ProxyError('INVALID_BACKUP_ID', 400);
  }
  const backupPath = join(spec.dir, backupId);
  let backupContent;
  try {
    backupContent = await readFile(backupPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') throw new ProxyError('BACKUP_NOT_FOUND', 404);
    throw error;
  }
  let current = '';
  let currentHash = 'MISSING';
  try {
    current = await readFile(spec.targetPath, 'utf8');
    currentHash = createHash('sha256').update(current).digest('hex').slice(0, 16);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const backupHash = createHash('sha256').update(backupContent).digest('hex').slice(0, 16);
  if (client.startsWith('antigravity-')) {
    let target;
    try {
      target = antigravitySelection(JSON.parse(backupContent));
    } catch {
      throw new ProxyError('UNSUPPORTED_RESTORE_FORMAT', 409);
    }
    return {
      client, backupId, targetRawPath: spec.targetPath, currentHash, backupHash,
      content: JSON.stringify(target),
      diffPreview: JSON.stringify(target, null, 2),
      note: '仅恢复 Rockfox 保存的供应商、账户和模型选择，不重启客户端。下次启动时将重新检查模型目录。',
    };
  }
  const plan = client === 'codex' ? codexRestorePlan(current, backupContent)
    : client === 'claude-code' ? claudeCodeRestorePlan(current, backupContent)
      : await claudeRestorePlan(current, backupContent, spec.dir);
  return {
    ...plan,
    client,
    backupId,
    targetRawPath: spec.targetPath,
    currentHash,
    backupHash,
    note: client === 'codex' ? '仅恢复网关模型、供应商和目录选择，缺少时补回受管供应商段。保留其他设置，写前备份。'
      : client === 'claude-code' ? '仅恢复 ~/.claude/settings.json 中的网关环境变量，保留其他设置。写前备份。'
        : '只切换现有配置库中的选中项，不替换其他配置或条目。写前备份。',
  };
}

export async function previewClientRestore(options) {
  const { content, ...preview } = await restorePlan(options);
  return preview;
}

export async function restoreClientBackup({
  client, backupId, expectedCurrentHash, expectedBackupHash, home = homedir(), platform = process.platform, env = process.env, directory,
}) {
  const spec = managedTargetForRestore(client, home, platform, env, directory);
  if (!expectedCurrentHash || !expectedBackupHash) throw new ProxyError('RESTORE_PREVIEW_REQUIRED', 409);
  const plan = await restorePlan({ client, backupId, home, platform, env, directory });
  if (plan.currentHash !== expectedCurrentHash || plan.backupHash !== expectedBackupHash) {
    throw new ProxyError('CONFIG_FILE_CHANGED_SINCE_PREVIEW', 409);
  }
  const safetyBackup = await backup(spec.targetPath);
  if (await fileContentHash(spec.targetPath) !== expectedCurrentHash
    || await fileContentHash(join(spec.dir, backupId)) !== expectedBackupHash) {
    throw new ProxyError('CONFIG_FILE_CHANGED_SINCE_PREVIEW', 409);
  }
  await writePrivate(spec.targetPath, plan.content);
  return {
    client,
    backupId,
    restoredPath: spec.targetPath,
    safetyBackupCreated: Boolean(safetyBackup),
  };
}

export async function configureClaude({
  directory, key, url, provider, home = homedir(), platform = process.platform, env = process.env,
  githubAccount, providerAccount, catalog, model = null,
}) {
  const account = selectedAccount(provider, providerAccount, githubAccount);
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
  const exported = await exportClaude({
    directory, key, url, provider, githubAccount, providerAccount, catalog, model,
  });
  const id = randomUUID();
  const path = join(library, `${id}.json`);
  const saved = await backup(metaPath);
  await writePrivate(path, await readFile(exported.path, 'utf8'));
  await writePrivate(metaPath, JSON.stringify({
    ...meta,
    appliedId: id,
    entries: [...meta.entries, {
      id,
      name: account
        ? `Local Copilot (${provider}/${account})`
        : `Local Copilot (${provider})`,
    }],
  }, null, 2));
  return { path, metaPath, backup: saved, previousAppliedId: meta.appliedId };
}

export function parseGatewayTarget(endpointUrl, gatewayUrl) {
  let target;
  let gateway;
  try {
    target = new URL(endpointUrl);
    gateway = new URL(gatewayUrl);
  } catch {
    return null;
  }
  if (target.origin !== gateway.origin) return null;
  const pathname = target.pathname.replace(/\/+$/, '');
  const wireMatch = /\/v1(\/responses|\/messages|\/chat\/completions)?$/.exec(pathname);
  const endpoint = wireMatch?.[1] === '/messages'
    ? '/v1/messages'
    : wireMatch?.[1] || '/responses';
  const basePath = wireMatch ? pathname.slice(0, wireMatch.index) : pathname;
  const claudeOnly = basePath.endsWith('/claude');
  const route = claudeOnly ? basePath.slice(0, -'/claude'.length) : basePath;
  if (!route) return { provider: 'unified', account: null, endpoint, claudeOnly };
  const scopedAccount = /^\/providers\/([^/]+)\/accounts\/([^/]+)$/.exec(route);
  if (scopedAccount) {
    return {
      provider: decodeURIComponent(scopedAccount[1]),
      account: decodeURIComponent(scopedAccount[2]),
      endpoint,
      claudeOnly,
    };
  }
  const scopedProvider = /^\/providers\/([^/]+)$/.exec(route);
  if (scopedProvider) {
    const provider = decodeURIComponent(scopedProvider[1]);
    if (provider === 'github') return null;
    return {
      provider,
      account: null,
      endpoint,
      claudeOnly,
    };
  }
  const legacyAccount = /^\/github\/accounts\/([^/]+)$/.exec(route);
  if (legacyAccount) {
    return { provider: 'github', account: decodeURIComponent(legacyAccount[1]), endpoint, claudeOnly };
  }
  if (route === '/m365') return { provider: 'm365', account: null, endpoint, claudeOnly };
  return null;
}

function targetAffected(target, changedKeys) {
  if (!changedKeys || changedKeys.size === 0) return true;
  if (target.provider === 'unified') return true;
  for (const key of changedKeys) {
    const [changedProvider, ...rest] = key.split(':');
    const changedAccount = rest.join(':');
    if (target.provider === 'github') {
      if (!target.account || changedAccount === target.account.toLowerCase()) return true;
      continue;
    }
    if (changedProvider !== target.provider) continue;
    if (!target.account || changedAccount === target.account.toLowerCase()) return true;
  }
  return false;
}

export function supportsVSCodeModel(model, target) {
  return typeof model?.id === 'string'
    && (!model.isDefaultAlias || target.provider !== 'unified')
    && (!target.claudeOnly || supportsClaudeMessages(model))
    && supportsWire(model, wireForEndpoint(target.endpoint));
}

export function vscodeSetupModels(models, url, provider, account) {
  const base = scopedBase(url, provider, account);
  const interfaces = [
    ['/responses', 'responses'],
    ['/v1/messages', 'messages'],
    ['/chat/completions', 'chat-completions'],
  ];
  return models.flatMap(model => {
    const match = interfaces.find(([endpoint]) => supportsVSCodeModel(model, { provider, endpoint }));
    if (!match) return [];
    const [endpoint, apiType] = match;
    const [entry] = buildVSCodeModelEntries([model], base + endpoint.replace(/^\/v1\//, '/'), { provider, endpoint }, []);
    return [{ ...entry, apiType }];
  });
}

function findVSCodeTargetGroupIndex(groups, url) {
  if (!Array.isArray(groups)) return -1;
  const gatewayMatches = [];
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    if (group?.vendor !== 'customendpoint') continue;
    if (Array.isArray(group.models) && group.models.some(item => item?.url && parseGatewayTarget(item.url, url))) {
      gatewayMatches.push(i);
    }
  }
  if (gatewayMatches.length) {
    const named = gatewayMatches.find(i => typeof groups[i].name === 'string'
      && groups[i].name.trim().toLowerCase() === 'rockfox camp');
    return named ?? gatewayMatches[0];
  }
  return groups.findIndex(group => group?.vendor === 'customendpoint'
    && typeof group.name === 'string'
    && group.name.trim().toLowerCase() === 'rockfox camp');
}

export async function inspectVSCodeTargetGroup({ home, platform, env, url }) {
  const path = vscodeModelsPath(home, platform, env);
  let raw;
  try { raw = await readFile(path, 'utf8'); }
  catch { return { path, exists: false, ready: false, groupName: null }; }
  let groups;
  try { groups = JSON.parse(raw); }
  catch { return { path, exists: true, ready: false, groupName: null }; }
  const index = findVSCodeTargetGroupIndex(groups, url);
  if (index < 0) return { path, exists: true, ready: false, groupName: null };
  const models = groups[index].models;
  return {
    path,
    hash: createHash('sha256').update(raw).digest('hex'),
    exists: true,
    ready: true,
    conflict: Array.isArray(models) && models.some(item => item?.url && !parseGatewayTarget(item.url, url)),
    groupName: typeof groups[index].name === 'string' && groups[index].name.trim()
      ? groups[index].name.trim()
      : 'Rockfox Camp',
  };
}

export async function configureVSCode({ home, platform, env, url, provider, providerAccount = null, catalog, expectedHash }) {
  const models = vscodeSetupModels(catalog, url, provider, providerAccount);
  if (!models.length) throw new ProxyError('VSCODE_COMPATIBLE_MODEL_REQUIRED', 409);
  const path = vscodeModelsPath(home, platform, env);
  let raw;
  try { raw = await readFile(path, 'utf8'); }
  catch { throw new ProxyError('VSCODE_GROUP_NOT_FOUND', 409); }
  if (expectedHash && expectedHash !== createHash('sha256').update(raw).digest('hex')) {
    throw new ProxyError('CONFIG_FILE_CHANGED_SINCE_PREVIEW', 409);
  }
  let groups;
  try { groups = JSON.parse(raw); }
  catch { throw new ProxyError('VSCODE_GROUP_NOT_FOUND', 409); }
  if (!Array.isArray(groups)) throw new ProxyError('VSCODE_GROUP_NOT_FOUND', 409);
  const index = findVSCodeTargetGroupIndex(groups, url);
  if (index < 0) throw new ProxyError('VSCODE_GROUP_NOT_FOUND', 409);
  const current = groups[index];
  const updatedGroup = {
    ...current,
    apiType: models[0].apiType,
    models,
  };
  const nextGroups = groups.map((group, i) => (i === index ? updatedGroup : group));
  const serialized = `${JSON.stringify(nextGroups, null, 2)}\n`;
  if (await readFile(path, 'utf8') !== raw) {
    throw new ProxyError('CONFIG_FILE_CHANGED_SINCE_PREVIEW', 409);
  }
  const saved = await backup(path);
  await writePrivate(path, serialized);
  return {
    path,
    groupName: typeof current.name === 'string' && current.name.trim() ? current.name.trim() : 'Rockfox Camp',
    modelCount: models.length,
    backupCreated: Boolean(saved),
  };
}

function buildVSCodeModelEntries(models, templateUrl, target, existingModels) {
  const existingById = new Map(existingModels
    .filter(item => typeof item?.id === 'string')
    .map(item => [item.id, item]));
  const fallbackOutput = existingModels.find(item => Number.isFinite(item?.maxOutputTokens))?.maxOutputTokens
    ?? 8192;
  const fallbackVision = existingModels.some(item => item?.vision === true);
  return models
    .filter(model => supportsVSCodeModel(model, target))
    .map(model => {
      const prior = existingById.get(model.id);
      const contextWindow = model.capabilities?.limits?.max_context_window_tokens
        ?? prior?.contextWindow
        ?? 128000;
      const baseName = model.display_name || model.name || model.catalogModelId || model.id;
      const displayName = target.provider === 'unified' && model.groupLabel
        ? `${baseName} (${model.groupLabel})`
        : prior?.name || baseName;
      return {
        ...(prior || {}),
        id: model.id,
        name: displayName,
        url: templateUrl,
        toolCalling: prior?.toolCalling ?? (model.capabilities?.supports?.tool_calls !== false),
        vision: prior?.vision ?? (fallbackVision && Boolean(model.capabilities?.supports?.vision)),
        contextWindow,
        maxOutputTokens: prior?.maxOutputTokens ?? fallbackOutput,
      };
    });
}

export async function fetchCompleteCatalog({
  url,
  key,
  provider,
  account = null,
  fetchImpl = globalThis.fetch,
  limit = 1000,
  maxPages = 20,
  timeoutMs = 30_000,
  includeOthers = false,
  source = 'admin',
  signal = null,
}) {
  const basePath = provider === 'unified'
    ? '/v1/models'
    : account
      ? provider === 'github'
        ? `/github/accounts/${encodeURIComponent(account)}/v1/models`
        : `/providers/${provider}/accounts/${encodeURIComponent(account)}/v1/models`
      : ['github', 'm365'].includes(provider)
        ? `/${provider}/v1/models`
        : `/providers/${provider}/v1/models`;
  const effectiveLimit = Math.min(1000, Math.max(1, Math.floor(Number(limit) || 1000)));
  const deadlineSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);
  const seenCursors = new Set();
  const seenIds = new Set();
  const models = [];
  let afterId = null;
  let pages = 0;
  let snapshotVersion = null;
  let firstMeta = null;

  while (true) {
    pages++;
    if (pages > maxPages) {
      return {
        ok: false,
        complete: false,
        partial: false,
        stale: false,
        hasMore: true,
        pages: pages - 1,
        reason: 'pagination_budget_exceeded',
        snapshotVersion,
        errors: [],
        models: [],
      };
    }
    const query = new URLSearchParams({ limit: String(effectiveLimit) });
    if (includeOthers) query.set('include_others', 'true');
    if (afterId) query.set('after_id', afterId);
    let response;
    try {
      response = await fetchImpl(`${url}${basePath}?${query}`, {
        headers: {
          Authorization: `Bearer ${key}`,
          ...(source ? { 'X-Rockfox-Source': source } : {}),
          ...(account
            ? {
              'X-Rockfox-Provider-Account': account,
              ...(provider === 'github' ? { 'X-Rockfox-GitHub-Account': account } : {}),
            }
            : {}),
        },
        redirect: 'error',
        signal: deadlineSignal,
      });
    } catch {
      return {
        ok: false,
        complete: false,
        partial: false,
        stale: false,
        hasMore: false,
        pages,
        reason: deadlineSignal.aborted ? 'catalog_timeout' : 'catalog_network_error',
        snapshotVersion,
        errors: [],
        models: [],
      };
    }
    const requestId = response.headers?.get?.('x-request-id') || null;
    if (!response.ok) {
      let code = `GATEWAY_HTTP_${response.status}`;
      try {
        const body = await response.json();
        if (typeof body?.error?.code === 'string') code = body.error.code;
      } catch {}
      return {
        ok: false,
        complete: false,
        partial: false,
        stale: false,
        hasMore: false,
        pages,
        status: response.status,
        code,
        requestId,
        reason: 'catalog_http_error',
        snapshotVersion,
        errors: [{ provider, providerAccount: account, code, status: response.status }],
        models: [],
      };
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      return {
        ok: false,
        complete: false,
        partial: false,
        stale: false,
        hasMore: false,
        pages,
        requestId,
        reason: 'invalid_catalog_payload',
        snapshotVersion,
        errors: [],
        models: [],
      };
    }
    const pageError = catalogPageError(payload, snapshotVersion);
    if (pageError) {
      return {
        ok: false,
        complete: false,
        partial: false,
        stale: false,
        hasMore: false,
        pages,
        requestId,
        reason: pageError,
        snapshotVersion,
        errors: [],
        models: [],
      };
    }
    const pageVersion = typeof payload.snapshot_version === 'string' ? payload.snapshot_version : null;
    if (pages === 1) {
      snapshotVersion = pageVersion;
      firstMeta = {
        requestId,
        source: payload.source || null,
        lastSuccessAt: payload.last_success_at || null,
        lastAttemptAt: payload.last_attempt_at || null,
        refreshError: payload.refresh_error || null,
      };
    }

    const errors = Array.isArray(payload.errors) ? payload.errors : [];
    const partial = Boolean(payload.partial || errors.length > 0);
    const stale = Boolean(payload.stale || payload.refresh_error || errors.some(item => item?.stale));
    if (partial || stale) {
      return {
        ok: true,
        complete: false,
        partial,
        stale,
        hasMore: Boolean(payload.has_more),
        pages,
        requestId: firstMeta?.requestId || requestId,
        reason: stale ? 'stale_catalog' : 'partial_catalog',
        snapshotVersion,
        source: firstMeta?.source || payload.source || (stale ? 'stale-cache' : 'cache'),
        lastSuccessAt: firstMeta?.lastSuccessAt || payload.last_success_at || null,
        lastAttemptAt: firstMeta?.lastAttemptAt || payload.last_attempt_at || null,
        refreshError: firstMeta?.refreshError || payload.refresh_error || null,
        errors,
        models: payload.data,
      };
    }

    for (const item of payload.data) {
      if (typeof item?.id !== 'string' || !item.id) continue;
      if (seenIds.has(item.id)) {
        return {
          ok: false,
          complete: false,
          partial: false,
          stale: false,
          hasMore: Boolean(payload.has_more),
          pages,
          requestId,
          reason: 'duplicate_model_id',
          snapshotVersion,
          errors: [],
          models: [],
        };
      }
      seenIds.add(item.id);
      models.push(item);
    }

    if (!payload.has_more) {
      return {
        ok: true,
        complete: true,
        partial: false,
        stale: false,
        hasMore: false,
        pages,
        requestId: firstMeta?.requestId || requestId,
        reason: null,
        snapshotVersion,
        source: firstMeta?.source || payload.source || 'cache',
        lastSuccessAt: firstMeta?.lastSuccessAt || payload.last_success_at || null,
        lastAttemptAt: firstMeta?.lastAttemptAt || payload.last_attempt_at || null,
        refreshError: null,
        errors: [],
        models,
      };
    }

    const nextCursor = typeof payload.last_id === 'string' ? payload.last_id : '';
    if (!nextCursor || !payload.data.length || seenCursors.has(nextCursor)) {
      return {
        ok: false,
        complete: false,
        partial: false,
        stale: false,
        hasMore: true,
        pages,
        requestId,
        reason: 'invalid_cursor',
        snapshotVersion,
        errors: [],
        models: [],
      };
    }
    seenCursors.add(nextCursor);
    afterId = nextCursor;
  }
}

export function managedCodexCatalogPath(home, provider, path) {
  if (!/^copilot_local_[a-z0-9_]+$/.test(provider) || !path || !isAbsolute(path)) return null;
  const standard = join(home, '.codex', `rockfox-${provider}-models.json`);
  return resolve(path) === resolve(standard) ? standard : null;
}

function targetSupported(target, isProviderSupported) {
  return target.provider === 'unified' || !isProviderSupported || isProviderSupported(target.provider) !== false;
}

async function syncCodexCatalog({ url, home, changedKeys, getCatalog, beforeCodexSync, dryRun, isProviderSupported }) {
  const codexDir = join(home, '.codex');
  const configPath = join(codexDir, 'config.toml');
  let text;
  try { text = await readFile(configPath, 'utf8'); }
  catch (error) {
    if (dryRun && error.code !== 'ENOENT') throw error;
    return { client: 'codex', updated: false, reason: 'not_configured' };
  }
  const providerName = /^model_provider\s*=\s*"([^"]+)"/m.exec(text)?.[1];
  const catalogLiteral = /^model_catalog_json[ \t]*=[ \t]*("(?:[^"\\\r\n]|\\[^\r\n])*")[ \t]*(?:#[^\r\n]*)?\r?$/m.exec(text)?.[1];
  if (!providerName?.startsWith('copilot_local_') || !catalogLiteral) {
    return { client: 'codex', updated: false, reason: 'not_managed' };
  }
  let catalogPath;
  try { catalogPath = JSON.parse(catalogLiteral); }
  catch { return { client: 'codex', updated: false, reason: 'invalid_catalog_path' }; }
  if (!managedCodexCatalogPath(home, providerName, catalogPath)) {
    return { client: 'codex', updated: false, reason: 'custom_catalog_path' };
  }
  const marker = `[model_providers.${providerName}]`;
  const start = text.indexOf(marker);
  if (start < 0) return { client: 'codex', updated: false, reason: 'provider_missing' };
  const next = text.indexOf('\n[', start + marker.length);
  const section = next < 0 ? text.slice(start) : text.slice(start, next);
  const baseUrl = /^base_url\s*=\s*"([^"]+)"/m.exec(section)?.[1];
  const target = baseUrl ? parseGatewayTarget(baseUrl, url) : null;
  if (!target) return { client: 'codex', updated: false, reason: 'different_gateway' };
  if (!targetSupported(target, isProviderSupported)) {
    return { client: 'codex', updated: false, reason: 'provider_unsupported' };
  }
  if (!targetAffected(target, changedKeys)) {
    return { client: 'codex', updated: false, reason: 'unaffected' };
  }
  const targetLabel = target.account ? `${target.provider}/${target.account}` : target.provider;
  const rawCatalog = await getCatalog(target.provider, target.account);
  let currentContent = '';
  try { currentContent = await readFile(catalogPath, 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const decision = decideCodexSync({
    targetLabel,
    rawCatalog,
    currentContent,
    buildCatalog: models => buildCodexModelCatalog(models, target.provider),
  });
  if (decision.action !== 'write') {
    const { action: _action, ...rest } = decision;
    return rest;
  }
  if (dryRun) return { client: 'codex', updated: false, wouldUpdate: true };
  await beforeCodexSync?.();
  if (await readFile(configPath, 'utf8') !== text) {
    return { client: 'codex', updated: false, skipped: true, reason: 'config_changed' };
  }
  await writePrivate(catalogPath, decision.serialized);
  return {
    client: 'codex',
    updated: true,
    restartRequired: true,
    target: decision.target,
    modelCount: decision.modelCount,
  };
}

async function syncVSCodeCatalog({ url, home, platform, env, changedKeys, getCatalog, dryRun, isProviderSupported }) {
  const vscodePath = vscodeModelsPath(home, platform, env);
  let raw;
  try { raw = await readFile(vscodePath, 'utf8'); }
  catch (error) {
    if (dryRun && error.code !== 'ENOENT') throw error;
    return { client: 'vscode', updated: false, reason: 'not_configured' };
  }
  let groups;
  try { groups = JSON.parse(raw); }
  catch { return { client: 'vscode', updated: false, reason: 'invalid_json' }; }
  if (!Array.isArray(groups)) return { client: 'vscode', updated: false, reason: 'invalid_json' };
  const groupTargets = groups.map(group => {
    if (group?.vendor !== 'customendpoint' || !Array.isArray(group.models) || !group.models.length) {
      return null;
    }
    const urls = [...new Set(group.models.map(item => item?.url).filter(Boolean))];
    if (urls.length !== 1) return null;
    const target = parseGatewayTarget(urls[0], url);
    if (!target || !targetSupported(target, isProviderSupported) || !targetAffected(target, changedKeys)) return null;
    const targetLabel = target.account ? `${target.provider}/${target.account}` : target.provider;
    return { target, url: urls[0], targetLabel, cacheKey: `${target.provider}:${target.account || ''}` };
  });
  const catalogsByKey = new Map();
  for (const match of groupTargets) {
    if (match && !catalogsByKey.has(match.cacheKey)) {
      catalogsByKey.set(match.cacheKey, await getCatalog(match.target.provider, match.target.account));
    }
  }
  const decision = decideVSCodeSync({
    groups,
    groupTargets,
    catalogsByKey,
    buildEntries: buildVSCodeModelEntries,
  });
  if (decision.action !== 'write') {
    const { action: _action, ...rest } = decision;
    return rest;
  }
  if (dryRun) return { client: 'vscode', updated: false, wouldUpdate: true };
  if (await readFile(vscodePath, 'utf8') !== raw) {
    return { client: 'vscode', updated: false, skipped: true, reason: 'config_changed' };
  }
  const saved = await backup(vscodePath);
  await writePrivate(vscodePath, decision.serialized);
  return {
    client: 'vscode',
    updated: true,
    restartRequired: false,
    groupsUpdated: decision.groupsUpdated,
    modelCount: decision.modelCount,
    backupCreated: Boolean(saved),
  };
}

async function inspectClaudeSync({ url, home, platform, env }) {
  const library = configureClaudePath(home, platform, env);
  try {
    const meta = JSON.parse(await readFile(join(library, '_meta.json'), 'utf8'));
    if (!meta?.appliedId) return { client: 'claude', updated: false, reason: 'not_configured' };
    const profile = JSON.parse(await readFile(join(library, `${meta.appliedId}.json`), 'utf8'));
    const target = parseGatewayTarget(profile?.inferenceGatewayBaseUrl, url);
    if (target && Array.isArray(profile.inferenceModels)) {
      return { client: 'claude', updated: false, dynamic: false, reason: 'explicit_models' };
    }
    return target
      ? { client: 'claude', updated: false, dynamic: true, reason: 'dynamic_discovery' }
      : { client: 'claude', updated: false, reason: 'different_gateway' };
  } catch {
    return { client: 'claude', updated: false, reason: 'not_configured' };
  }
}

export async function syncClientModelCatalogs({
  url,
  home = homedir(),
  platform = process.platform,
  env = process.env,
  dryRun = false,
  changedKeys = null,
  getCatalog,
  isProviderSupported,
  beforeCodexSync,
  withSyncLock = (_client, operation) => operation(),
}) {
  const settled = await Promise.allSettled([
    withSyncLock('codex', () => syncCodexCatalog({ url, home, changedKeys, getCatalog, beforeCodexSync, dryRun, isProviderSupported })),
    withSyncLock('vscode', () => syncVSCodeCatalog({ url, home, platform, env, changedKeys, getCatalog, dryRun, isProviderSupported })),
    inspectClaudeSync({ url, home, platform, env }),
  ]);
  const results = settled.map((result, index) => result.status === 'fulfilled' ? result.value : {
    client: ['codex', 'vscode', 'claude'][index], failed: true, updated: false,
    reason: result.reason instanceof ProxyError ? result.reason.code : 'CLIENT_SYNC_FAILED',
  });
  return {
    syncedAt: new Date().toISOString(),
    updatedClients: results.filter(item => item.updated).map(item => item.client),
    restartRequired: results.some(item => item.updated && item.restartRequired),
    results,
  };
}
