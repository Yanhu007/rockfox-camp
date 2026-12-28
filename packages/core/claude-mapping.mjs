import { isClaudeNativeModel, supportsClaudeDesktop, supportsClaudeMapping } from '../../capabilities.mjs';
import { isProviderId, validateProviderAccount } from '../../providerRegistry.mjs';
import { ProxyError } from '../../state.mjs';

export const CLAUDE_ALIAS_PREFIX = 'camp-claude-sonnet-4-6--';
const CLAUDE_MODEL_LIMIT = 200;

// These are private Desktop routing slots, not provider model IDs.
const slots = [
  ['Sonnet', 'camp-claude-sonnet-4-6'],
  ['Opus', 'camp-claude-opus-4-6'],
  ['Haiku', 'camp-claude-haiku-4-5'],
];

export function claudeSlots(raw) {
  return slots.map(([tier, name]) => ({
    name, labelOverride: `${raw} · ${tier}`, anthropicFamilyTier: tier.toLowerCase(),
  }));
}

export function claudeAliasName(id) {
  return `${CLAUDE_ALIAS_PREFIX}${id}`;
}

export function decodeClaudeAlias(name) {
  if (typeof name !== 'string' || !name.startsWith(CLAUDE_ALIAS_PREFIX)) return null;
  const decoded = name.slice(CLAUDE_ALIAS_PREFIX.length);
  return decoded || null;
}

export function claudeCatalogSlots(catalog = [], provider = 'unified') {
  const eligible = catalog.filter(item =>
    (provider !== 'unified' || !item.isDefaultAlias) && supportsClaudeDesktop(item, provider));
  if (eligible.length > CLAUDE_MODEL_LIMIT) throw new ProxyError('CLAUDE_TOO_MANY_MODELS', 409);
  const ordered = [...eligible];
  const first = ordered[0];
  if (first && (first.provider || first.owned_by) === 'agnes') {
    const flash = first.providerAccount ? `agnes/${first.providerAccount}/agnes-3.0-flash` : 'agnes-3.0-flash';
    const index = ordered.findIndex(item => item.id === flash);
    if (index > 0) ordered.unshift(...ordered.splice(index, 1));
  }
  return ordered.map(item => {
    if (isClaudeNativeModel(item, provider)) return { name: item.id };
    const label = provider === 'unified'
      ? `${item.display_name || item.catalogModelId || item.id} (${item.provider}/${item.providerAccount})`
      : (item.display_name || item.id);
    return { name: claudeAliasName(item.id), labelOverride: label, anthropicFamilyTier: 'sonnet' };
  });
}

export function claudeCatalogMapping(provider, account = null) {
  if (provider === 'unified') {
    if (account) throw new ProxyError('AMBIGUOUS_PROVIDER_ACCOUNT', 400);
    return {
      mode: 'catalog', path: '/claude/compat', provider: 'unified', account: null,
      targetProvider: null, targetAccount: null, raw: null, model: null,
    };
  }
  if (provider === 'anthropic' || !isProviderId(provider)) throw new ProxyError('INVALID_PROVIDER', 400);
  validateProviderAccount(provider, account);
  return {
    mode: 'catalog', path: `/providers/${provider}/accounts/${account}/claude/compat`,
    provider, account, targetProvider: provider, targetAccount: account, raw: null, model: null,
  };
}

export function parseClaudeMapping(path) {
  const unifiedSingle = /^\/claude\/compat\/([a-z0-9][a-z0-9-]{0,63})\/([\w.-]{1,100})\/([a-z0-9][\w.:-]{0,199})(?=\/|$)/i.exec(path);
  if (unifiedSingle && unifiedSingle[1].toLowerCase() !== 'v1') {
    const [prefix, rawProvider, targetAccount, raw] = unifiedSingle;
    const targetProvider = rawProvider.toLowerCase();
    if (targetProvider === 'anthropic') return null;
    return {
      mode: 'single', path: prefix, targetProvider, targetAccount, raw, provider: 'unified',
      account: null, model: `${targetProvider}/${targetAccount}/${raw}`,
    };
  }
  const scopedSingle = /^\/providers\/([a-z0-9][a-z0-9-]{0,63})\/accounts\/([\w.-]{1,100})\/claude\/compat\/([a-z0-9][\w.:-]{0,199})(?=\/|$)/i.exec(path);
  if (scopedSingle && scopedSingle[3].toLowerCase() !== 'v1') {
    const [prefix, rawProvider, targetAccount, raw] = scopedSingle;
    const targetProvider = rawProvider.toLowerCase();
    if (targetProvider === 'anthropic') return null;
    return {
      mode: 'single', path: prefix, targetProvider, targetAccount, raw, provider: targetProvider,
      account: targetAccount, model: raw,
    };
  }
  if (/^\/claude\/compat(?=\/v1\/|$)/i.test(path)) {
    return {
      mode: 'catalog', path: '/claude/compat', targetProvider: null, targetAccount: null,
      raw: null, provider: 'unified', account: null, model: null,
    };
  }
  const scopedCatalog = /^\/providers\/([a-z0-9][a-z0-9-]{0,63})\/accounts\/([\w.-]{1,100})\/claude\/compat(?=\/v1\/|$)/i.exec(path);
  if (scopedCatalog) {
    const [prefix, rawProvider, targetAccount] = scopedCatalog;
    const targetProvider = rawProvider.toLowerCase();
    if (targetProvider === 'anthropic') return null;
    return {
      mode: 'catalog', path: prefix, targetProvider, targetAccount,
      raw: null, provider: targetProvider, account: targetAccount, model: null,
    };
  }
  return null;
}

export function claudeMapping(provider, account, model) {
  const path = provider === 'unified' ? `/claude/compat/${model}`
    : `/providers/${provider}/accounts/${account}/claude/compat/${model}`;
  const mapping = parseClaudeMapping(path);
  if (!mapping || mapping.mode !== 'single' || mapping.path !== path || mapping.provider !== provider
    || mapping.account !== account || mapping.model !== model || model.length > 200) {
    throw new ProxyError('INVALID_MODEL', 400);
  }
  if (!isProviderId(mapping.targetProvider)) throw new ProxyError('INVALID_PROVIDER', 400);
  validateProviderAccount(mapping.targetProvider, mapping.targetAccount);
  return mapping;
}

export function mappedClaudeModel(models, mapping, account, stale) {
  if (stale) throw new ProxyError('INCOMPLETE_MODEL_CATALOG', 503);
  if (account && account !== mapping.targetAccount) throw new ProxyError('AMBIGUOUS_PROVIDER_ACCOUNT', 400);
  const target = models.find(item => item.id === mapping.raw);
  if (!target) throw new ProxyError('MODEL_NOT_FOUND', 404);
  if (!supportsClaudeMapping(target, mapping.targetProvider)) throw new ProxyError('MODEL_WIRE_NOT_SUPPORTED', 400);
  return target;
}
