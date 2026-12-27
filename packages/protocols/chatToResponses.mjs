import { ProxyError } from '../../state.mjs';
import { createChatReader } from './chatCompletion.mjs';
import { appendChatCall, resolveChatCall, toolArguments } from './chatTools.mjs';

const invalidCall = () => new ProxyError('INVALID_UPSTREAM_TOOL_CALL');
const browserPrefix = '::browser-complete';
const browserLine = /^ {0,3}(::browser-complete[ \t]*\{[ \t]*title[ \t]*=[ \t]*"(?:[^"\\\r\n]|\\[^\r\n])+"[ \t]*\})[ \t]*\r?$/;

function responseUsage(usage) {
  // Codex requires complete counters when usage is present. Missing measurements are not zeroes.
  if (usage?.inputTokens == null || usage.outputTokens == null || usage.totalTokens == null) return null;
  return {
    input_tokens: usage.inputTokens, output_tokens: usage.outputTokens, total_tokens: usage.totalTokens,
    ...(usage.cachedTokens != null && { input_tokens_details: {
      cached_tokens: usage.cachedTokens, cache_write_tokens: usage.cacheWriteTokens,
    } }),
    ...(usage.reasoningTokens != null && { output_tokens_details: { reasoning_tokens: usage.reasoningTokens } }),
  };
}

export function createChatOutput({ body, identities }, { id, model, maximum, codex = false }) {
  const base = { id: `resp_${id}`, object: 'response', created_at: Math.floor(Date.now() / 1000),
    model, store: false, parallel_tool_calls: body.parallel_tool_calls ?? true,
    output: [], status: 'in_progress', error: null, incomplete_details: null, usage: null };
  const items = [];
  const calls = new Map();
  const callIds = new Set();
  const reader = createChatReader(body, maximum);
  const { diagnostics, readFrame, retain, invalidResponse } = reader;
  let streamedText = false;
  let sequence = 0;
  let events = [];
  let firstLine = codex ? '' : null;
  let browserNotice = false;

  function emit(type, fields) {
    if (!body.stream) return;
    const frame = `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence + events.length, ...fields })}\n\n`;
    if (Buffer.byteLength(frame) > maximum) throw new ProxyError('STREAM_EVENT_TOO_LARGE');
    events.push(frame);
  }

  function takeEvents() {
    const batch = events;
    sequence += batch.length;
    events = [];
    return batch;
  }

  function textDelta(kind, delta) {
    if (delta == null || delta === '') return;
    let entry = items.at(-1);
    if (entry?.kind !== kind) {
      const index = items.length;
      const item = kind === 'reasoning_text'
        ? { type: 'reasoning', id: `rs_${id}_${index}`, summary: [] }
        : { type: 'message', id: `msg_${id}_${index}`, role: 'assistant' };
      const field = kind === 'refusal' ? 'refusal' : 'text';
      const part = { type: kind, [field]: '', ...(kind === 'output_text' && { annotations: [] }) };
      const ref = { item_id: item.id, output_index: index, content_index: 0 };
      entry = { kind, item, ref, part, field, text: '' };
      items.push(entry);
      emit('response.output_item.added', { output_index: index, item: { ...item, content: [], status: 'in_progress' } });
      if (item.type === 'message') emit('response.content_part.added', { ...ref, part });
    }
    entry.text += retain(delta);
    emit(`response.${kind}.delta`, { ...entry.ref, delta });
  }

  function assistantText(delta, end) {
    if (firstLine === null) return textDelta('output_text', delta);
    if (delta != null && typeof delta !== 'string') throw invalidResponse('invalid-delta');
    const text = firstLine + (delta ?? '');
    const start = text.replace(/^(?:\r?\n)+/, '');
    const newline = start.indexOf('\n');
    const line = newline < 0 ? start : start.slice(0, newline);
    const prefix = line.trimStart();
    const marker = line.length <= 1024 && browserLine.exec(line)?.[1];
    const rest = marker && newline >= 0 ? start.slice(newline + 1).replace(/^(?:\r?\n)+/, '') : '';
    // Only delay a potential first-line directive, never a normal paragraph or a code block.
    if (!end && text.length <= 1024 && (newline < 0
      ? browserPrefix.startsWith(prefix) || prefix.startsWith(browserPrefix)
      : marker && !rest.trim())) {
      firstLine = text;
      return;
    }
    firstLine = null;
    if (!marker) return textDelta('output_text', text);

    // Codex consumes the directive as a standalone progress item, not as answer deltas.
    const index = items.length;
    const item = { type: 'message', id: `msg_${id}_${index}`, role: 'assistant', phase: 'commentary',
      status: 'completed', content: [{ type: 'output_text', text: retain(marker), annotations: [] }] };
    items.push({ kind: 'browser-notice', final: item });
    browserNotice = true;
    emit('response.output_item.added', { output_index: index, item: { ...item, status: 'in_progress', content: [] } });
    emit('response.output_item.done', { output_index: index, item });
    textDelta('output_text', rest);
  }

  function startCall(call) {
    const identity = resolveChatCall(call, identities, callIds, body.tool_choice);
    const type = identity.type === 'custom' ? 'custom_tool_call'
      : identity.type === 'tool_search' ? 'tool_search_call' : 'function_call';
    call.item = {
      type, id: `fc_${id}_${call.index}`, call_id: call.id,
      ...(identity.name && { name: identity.name }), ...(identity.namespace && { namespace: identity.namespace }),
      ...(identity.execution && { execution: identity.execution }),
    };
    call.ref = { item_id: call.item.id, output_index: call.index };
    const initial = type === 'custom_tool_call' ? { input: '' } : { arguments: type === 'tool_search_call' ? {} : '' };
    emit('response.output_item.added', { output_index: call.index, item: { ...call.item, status: 'in_progress', ...initial } });
  }

  function toolDelta(delta, ordinal) {
    let { call, fragment } = appendChatCall(calls, delta, ordinal, body, retain);
    if (call.index == null) {
      call.kind = 'tool';
      call.index = items.length;
      items.push(call);
    }
    if (!call.item && call.id && call.arguments && identities.has(call.name)) {
      startCall(call);
      fragment = call.arguments;
    }
    if (call.item?.type === 'function_call' && fragment) {
      emit('response.function_call_arguments.delta', { ...call.ref, delta: fragment });
    }
  }

  function push(data) {
    const message = reader.readChoice(data);
    if (!sequence) {
      emit('response.created', { response: base });
      emit('response.in_progress', { response: base });
    }
    if (!message) return takeEvents();
    textDelta('reasoning_text', message?.reasoning_content);
    assistantText(message?.content, !body.stream || diagnostics.finishReason || message?.refusal || message?.tool_calls?.length);
    textDelta('refusal', message?.refusal);
    if (message?.tool_calls != null) {
      if (!Array.isArray(message.tool_calls)) throw invalidCall();
      message.tool_calls.forEach(toolDelta);
    }
    if (body.stream && (message?.content || message?.reasoning_content || message?.refusal)) streamedText = true;
    return takeEvents();
  }

  function finish(usage) {
    const finishReason = reader.finishReason();
    const reason = finishReason === 'length' ? 'max_output_tokens' : finishReason === 'content_filter' ? 'content_filter' : null;
    const status = reason ? 'incomplete' : 'completed';
    if (!reason) {
      if (!calls.size && (finishReason === 'tool_calls' || body.tool_choice === 'required' || body.tool_choice?.function
        || !items.some(entry => ['output_text', 'refusal'].includes(entry.kind) && entry.text.trim()))) {
        throw invalidResponse('missing-output');
      }
      // An item.done can cause Codex to execute a tool. Validate the whole batch before committing any call.
      for (const call of calls.values()) {
        if (!call.item) startCall(call);
        call.final = { ...call.item, status, ...toolArguments({ type: call.item.type, arguments: call.arguments }) };
      }
    }
    const output = [];
    for (const entry of items) {
      if (entry.kind === 'browser-notice') {
        output.push(entry.final);
        continue;
      }
      let item;
      if (entry.kind === 'tool') {
        if (reason) continue;
        item = entry.final;
        if (item.type === 'function_call') {
          emit('response.function_call_arguments.done', { ...entry.ref, name: item.name, arguments: item.arguments });
        } else if (item.type === 'custom_tool_call') {
          emit('response.custom_tool_call_input.delta', { ...entry.ref, delta: item.input });
          emit('response.custom_tool_call_input.done', { ...entry.ref, input: item.input });
        }
      } else {
        const part = { ...entry.part, [entry.field]: entry.text };
        item = { ...entry.item, status, content: [part] };
        if (browserNotice && entry.kind === 'output_text' && finishReason === 'stop' && !calls.size) {
          item.phase = 'final_answer';
        }
        emit(`response.${entry.kind}.done`, { ...entry.ref, [entry.field]: entry.text });
        if (item.type === 'message') emit('response.content_part.done', { ...entry.ref, part });
      }
      output.push(item);
      emit('response.output_item.done', { output_index: entry.ref.output_index, item });
    }
    const response = { ...base, status, output, usage: responseUsage(usage),
      ...(reason ? { incomplete_details: { reason } } : { completed_at: Math.floor(Date.now() / 1000) }) };
    emit(`response.${status}`, { response });
    return { response, incomplete: Boolean(reason), events: takeEvents() };
  }

  function failed(code) {
    // Codex retries generic response.failed events, regenerating an answer it has already displayed.
    const status = streamedText ? 'incomplete' : 'failed';
    const response = { ...base, status, error: { code, message: code },
      ...(streamedText && { incomplete_details: { reason: 'upstream_error' } }) };
    const type = `response.${status}`;
    const data = JSON.stringify({ type, sequence_number: sequence, response });
    const frame = `event: ${type}\ndata: ${data}\n\n`;
    return Buffer.byteLength(frame) <= maximum ? frame : null;
  }

  return { readFrame, push, finish, failed, diagnostics };
}
