import { limitedJson } from './providers.mjs';

const CODES = new Set([
  'invalid_request_error', 'invalid_request', 'invalid_body', 'invalid_model',
  'invalid_model_family', 'model_not_allowed', 'context_length_exceeded',
  'content_filter', 'rate_limit_exceeded', 'quota_exceeded', 'insufficient_quota',
  'unauthorized', 'authentication_error', 'permission_error', 'not_found_error',
  'access_blocked', 'copilot_cli_entra_access_disabled',
]);
const POLICY_CODES = new Set(['access_blocked', 'copilot_cli_entra_access_disabled']);
const TOOL_TYPES = new Set(['function', 'namespace', 'web_search', 'web_search_preview', 'custom',
  'tool_search', 'image_generation', 'code_interpreter', 'mcp', 'local_shell', 'computer_use_preview']);
const PARAMETERS = [
  'max_output_tokens', 'max_tokens', 'temperature', 'top_p', 'top_k', 'thinking', 'budget_tokens',
  'output_config', 'effort', 'context_management', 'cache_control', 'metadata',
  'user_id', 'tools', 'tool_choice', 'input_schema', 'system', 'messages',
  'anthropic-beta', 'betas', 'speed', 'service_tier', 'model', 'stream',
];

export async function upstreamRejection(response, tools) {
  try {
    const body = await limitedJson(response, 64 * 1024);
    const error = body?.error;
    const rawCode = error?.code ?? body?.code ?? error?.type;
    const upstreamCode = CODES.has(rawCode) ? rawCode : 'unclassified';
    if (response.status === 403 && POLICY_CODES.has(upstreamCode)) {
      return { upstreamCode, parameters: [], reason: 'application-policy' };
    }
    const text = [error?.message, error?.param, body?.message]
      .filter(value => typeof value === 'string').join(' ').slice(0, 16_384);
    const parameters = PARAMETERS.filter(name =>
      new RegExp(`(^|[^A-Za-z0-9_])${name}([^A-Za-z0-9_]|$)`, 'i').test(text));
    if (response.status === 400 && Array.isArray(tools) && parameters.includes('tools')) {
      const variant = /\btools\s*(?:\[(\d+)\])?\.type:\s*unknown variant\s+[`'"]?(\w+)\b/i.exec(text);
      if (variant && TOOL_TYPES.has(variant[2])
        && (variant[1] === undefined ? tools.some(tool => tool?.type === variant[2]) : tools[variant[1]]?.type === variant[2])) {
        return { upstreamCode, parameters, reason: 'unsupported-parameter', rejectedToolType: variant[2] };
      }
    }
    const reason = /not supported|unsupported|not allowed|not permitted|extra inputs|unknown (?:field|parameter)|unrecognized/i.test(text)
      ? 'unsupported-parameter'
      : /required|must (?:be|have)|expected|invalid|greater than|less than|at least|at most/i.test(text)
        ? 'invalid-parameter' : 'unclassified';
    return { upstreamCode, parameters, reason };
  } catch {
    await response.body?.cancel().catch(() => {});
    return { upstreamCode: 'unclassified', parameters: [], reason: 'unreadable-error' };
  }
}
