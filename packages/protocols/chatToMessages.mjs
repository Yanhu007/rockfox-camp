import { ProxyError } from '../../state.mjs';
import { createChatReader } from './chatCompletion.mjs';
import { appendChatCall, parseToolInput, resolveChatCall } from './chatTools.mjs';

function messageUsage(usage = {}) {
  const { inputTokens, outputTokens, cachedTokens, cacheWriteTokens } = usage;
  // Chat includes cached input in prompt_tokens; Messages reports it separately.
  const uncached = inputTokens - (cachedTokens ?? 0) - (cacheWriteTokens ?? 0);
  return {
    ...(uncached >= 0 && { input_tokens: uncached }),
    ...(outputTokens != null && { output_tokens: outputTokens }),
    ...(cachedTokens != null && { cache_read_input_tokens: cachedTokens }),
    ...(cacheWriteTokens != null && { cache_creation_input_tokens: cacheWriteTokens }),
  };
}

function frame(type, data) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
}

export function createMessagesOutput({ body, identities, showThinking }, { id, model, maximum }) {
  const reader = createChatReader(body, maximum);
  const { retain, invalidResponse } = reader;
  const base = { id: `msg_${id}`, type: 'message', role: 'assistant', model, stop_reason: null, stop_sequence: null };
  const calls = new Map();
  const content = [];
  let events = [];
  let started = false;
  let active;
  let refused = false;
  let receivedOutput = false;

  function emit(type, data) {
    if (!body.stream) return;
    const event = frame(type, data);
    if (Buffer.byteLength(event) > maximum) throw new ProxyError('STREAM_EVENT_TOO_LARGE');
    events.push(event);
  }

  function takeEvents() {
    const batch = events;
    events = [];
    return batch;
  }

  function closeBlock() {
    if (active) emit('content_block_stop', { index: content.length - 1 });
    active = undefined;
  }

  function append(type, value) {
    if (value == null || value === '') return;
    retain(value);
    receivedOutput = true;
    if (type === 'thinking' && !showThinking) return;
    if (active?.type !== type) {
      closeBlock();
      active = { type, [type]: '' };
      emit('content_block_start', { index: content.length, content_block: active });
      content.push(active);
    }
    active[type] += value;
    emit('content_block_delta', { index: content.length - 1, delta: { type: `${type}_delta`, [type]: value } });
  }

  function push(data) {
    const message = reader.readChoice(data);
    if (!message) return [];
    if (!started) {
      started = true;
      emit('message_start', { message: { ...base, content: [], usage: { output_tokens: 0 } } });
    }
    append('thinking', message.reasoning_content);
    append('text', message.content);
    if (message.refusal) {
      refused = true;
      append('text', message.refusal);
    }
    if (message.tool_calls != null) {
      if (!Array.isArray(message.tool_calls)) throw new ProxyError('INVALID_UPSTREAM_TOOL_CALL');
      message.tool_calls.forEach((delta, index) => appendChatCall(calls, delta, index, body, retain));
    }
    return takeEvents();
  }

  function finish(usage) {
    const reason = reader.finishReason();
    const incomplete = reason === 'length' || reason === 'content_filter';
    const stop = reason === 'length' ? 'max_tokens' : reason === 'content_filter' || refused ? 'refusal'
      : reason === 'tool_calls' ? 'tool_use' : 'end_turn';
    closeBlock();
    if (!incomplete) {
      if (Boolean(calls.size) !== (reason === 'tool_calls') || (calls.size && refused)) {
        throw invalidResponse('conflicting-finish');
      }
      if (!calls.size && (body.tool_choice === 'required' || body.tool_choice?.function
        || (!content.length && !receivedOutput))) throw invalidResponse('missing-output');

      // A block_stop may trigger execution. Keep the complete batch private until
      // every call is valid and the transport has supplied its terminal frame.
      const ids = new Set();
      for (let ordinal = 0; ordinal < calls.size; ordinal++) {
        const call = calls.get(ordinal);
        if (!call) throw new ProxyError('INVALID_UPSTREAM_TOOL_CALL');
        const { name } = resolveChatCall(call, identities, ids, body.tool_choice);
        const input = parseToolInput(call.arguments);
        const block = { type: 'tool_use', id: call.id, name, input };
        const index = content.length;
        content.push(block);
        emit('content_block_start', { index, content_block: { ...block, input: {} } });
        emit('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: call.arguments } });
        emit('content_block_stop', { index });
      }
    }
    const delta = { stop_reason: stop, stop_sequence: null };
    const reported = messageUsage(usage);
    emit('message_delta', { delta, usage: reported });
    emit('message_stop');
    return { response: { ...base, ...delta, content, usage: reported }, incomplete, events: takeEvents() };
  }

  function failed(code) {
    const event = frame('error', { error: { type: 'api_error', message: code } });
    return Buffer.byteLength(event) <= maximum ? event : null;
  }

  return { readFrame: reader.readFrame, diagnostics: reader.diagnostics, push, finish, failed };
}
