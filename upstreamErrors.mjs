import { limitedJson } from './providers.mjs';

const CODES = new Set([
  'invalid_request_error', 'invalid_request', 'invalid_body', 'invalid_model',
  'invalid_model_family', 'model_not_allowed', 'context_length_exceeded',
  'content_filter', 'rate_limit_exceeded', 'quota_exceeded', 'insufficient_quota',
  'unauthorized', 'authentication_error', 'permission_error', 'not_found_error',
]);
const PARAMETERS = [
  'max_tokens', 'temperature', 'top_p', 'top_k', 'thinking', 'budget_tokens',
  'output_config', 'effort', 'context_management', 'cache_control', 'metadata',
  'user_id', 'tools', 'tool_choice', 'input_schema', 'system', 'messages',
  'anthropic-beta', 'betas', 'speed', 'service_tier', 'model', 'stream',
];

export async function upstreamRejection(response) {
  try {
    const body = await limitedJson(response, 64 * 1024);
    const error = body?.error;
    const code = error?.code ?? error?.type ?? body?.code;
    const text = [error?.message, error?.param, body?.message]
      .filter(value => typeof value === 'string').join(' ').slice(0, 16_384);
    const parameters = PARAMETERS.filter(name =>
      new RegExp(`(^|[^A-Za-z0-9_])${name}([^A-Za-z0-9_]|$)`, 'i').test(text));
    const reason = /not supported|unsupported|not allowed|not permitted|extra inputs|unknown (?:field|parameter)|unrecognized/i.test(text)
      ? 'unsupported-parameter'
      : /required|must (?:be|have)|expected|invalid|greater than|less than|at least|at most/i.test(text)
        ? 'invalid-parameter' : 'unclassified';
    return { upstreamCode: CODES.has(code) ? code : 'unclassified', parameters, reason };
  } catch {
    await response.body?.cancel().catch(() => {});
    return { upstreamCode: 'unclassified', parameters: [], reason: 'unreadable-error' };
  }
}
