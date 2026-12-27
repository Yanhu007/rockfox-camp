import { ProxyError } from '../../state.mjs';
import { normalizeInferenceUsage } from '../../usage.mjs';

function emptyChoice(choice) {
  if (choice.message != null || choice.text != null || choice.error != null) return false;
  const { delta } = choice;
  if (delta == null) return true;
  return typeof delta === 'object' && !Array.isArray(delta) && Object.entries(delta).every(([key, value]) =>
    value == null || (key === 'role' && value === 'assistant')
    || (key === 'tool_calls' && Array.isArray(value) && value.length === 0)
    || (['content', 'reasoning_content', 'refusal'].includes(key) && value === ''));
}

// One upstream Chat choice per request. Transport completion ([DONE]) is
// checked separately by the gateway, before either client may commit tools.
export function createChatReader({ stream }, maximum) {
  const diagnostics = {};
  let buffered = 0;

  function invalidResponse(issue) {
    diagnostics.streamIssue = issue;
    return new ProxyError('UPSTREAM_DOMAIN_FAILURE');
  }

  function readFrame(frame) {
    const lines = frame.split(/\r?\n/);
    if (lines.some(line => /^event:\s*error\s*$/.test(line))) throw invalidResponse('error-event');
    const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n').trim();
    if (!data || data === '[DONE]') return data;
    let value;
    try { value = JSON.parse(data); }
    catch { throw new ProxyError('INVALID_UPSTREAM_JSON'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidResponse('invalid-frame');
    return value;
  }

  function retain(value) {
    if (typeof value !== 'string') throw invalidResponse('invalid-delta');
    buffered += Buffer.byteLength(value);
    if (buffered > maximum) throw new ProxyError('UPSTREAM_RESPONSE_TOO_LARGE');
    return value;
  }

  function readChoice(data) {
    if (!data || data.error || data.type === 'error' || ['failed', 'incomplete', 'cancelled'].includes(data.status)) {
      throw invalidResponse('upstream-error');
    }
    const { choices } = data;
    const { finishReason } = diagnostics;
    // A usage receipt is allowed after the last choice, but is not completion evidence.
    const receipt = stream && data.usage && normalizeInferenceUsage(data, 'chat');
    if (receipt && ((Array.isArray(choices) && !choices.length) || (finishReason && choices == null))) {
      if (data.delta != null || data.message != null || data.content != null || data.tool_calls != null) {
        throw invalidResponse('invalid-receipt');
      }
      diagnostics.streamTail = choices == null ? 'no-choices' : 'empty-choices';
      return null;
    }
    if (!Array.isArray(choices) || choices.length !== 1 || !choices[0] || typeof choices[0] !== 'object'
      || Array.isArray(choices[0]) || (choices[0].index ?? 0) !== 0) {
      throw invalidResponse('invalid-choices');
    }
    const choice = choices[0];
    if (finishReason) {
      if (choice.finish_reason != null && choice.finish_reason !== finishReason) throw invalidResponse('conflicting-finish');
      if (!emptyChoice(choice) || (!receipt && !choice.finish_reason)) throw invalidResponse('data-after-finish');
      diagnostics.streamTail = choice.finish_reason ? 'repeated-finish' : 'empty-delta';
      return null;
    }
    const message = stream ? choice.delta : choice.message;
    if (choice.error || (message != null && (typeof message !== 'object' || Array.isArray(message)))
      || message?.function_call != null || message?.error != null) throw invalidResponse('invalid-delta');
    if (message?.role && message.role !== 'assistant') throw invalidResponse('unexpected-role');
    if (choice.finish_reason != null) {
      if (!['stop', 'tool_calls', 'length', 'content_filter'].includes(choice.finish_reason)) {
        throw invalidResponse('unknown-finish');
      }
      diagnostics.finishReason = choice.finish_reason;
    }
    return message ?? {};
  }

  function finishReason() {
    if (diagnostics.finishReason) return diagnostics.finishReason;
    if (!stream) throw invalidResponse('missing-finish');
    diagnostics.streamIssue = 'missing-finish';
    throw new ProxyError('INCOMPLETE_UPSTREAM_STREAM');
  }

  return { readFrame, readChoice, retain, invalidResponse, finishReason, diagnostics };
}
