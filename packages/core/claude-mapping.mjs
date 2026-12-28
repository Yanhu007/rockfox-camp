import { supportsClaudeMapping } from '../../capabilities.mjs';
import { isProviderId, validateProviderAccount } from '../../providerRegistry.mjs';
import { ProxyError } from '../../state.mjs';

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

export function parseClaudeMapping(path) {
  const unified = /^\/claude\/compat\/([a-z0-9][a-z0-9-]{0,63})\/([\w.-]{1,100})\/([a-z0-9][\w.:-]{0,199})(?=\/|$)/i.exec(path);
  const match = unified || /^\/providers\/([a-z0-9][a-z0-9-]{0,63})\/accounts\/([\w.-]{1,100})\/claude\/compat\/([a-z0-9][\w.:-]{0,199})(?=\/|$)/i.exec(path);
  if (!match) return null;
  const [prefix, rawProvider, targetAccount, raw] = match;
  const targetProvider = rawProvider.toLowerCase();
  if (targetProvider === 'anthropic') return null;
  return {
    path: prefix, targetProvider, targetAccount, raw, provider: unified ? 'unified' : targetProvider,
    account: unified ? null : targetAccount, model: unified ? `${targetProvider}/${targetAccount}/${raw}` : raw,
  };
}

export function claudeMapping(provider, account, model) {
  const path = provider === 'unified' ? `/claude/compat/${model}`
    : `/providers/${provider}/accounts/${account}/claude/compat/${model}`;
  const mapping = parseClaudeMapping(path);
  if (!mapping || mapping.path !== path || mapping.provider !== provider || mapping.account !== account
    || mapping.model !== model || model.length > 200) throw new ProxyError('INVALID_MODEL', 400);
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
