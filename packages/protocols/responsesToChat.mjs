import { ProxyError } from '../../state.mjs';
import { chatToolName, chatTools, invalidHistory as historyError } from './chatTools.mjs';

const unsupported = () => new ProxyError('UNSUPPORTED_RESPONSES_INPUT', 400,
  'This input or option cannot be represented by this Chat Completions route.');
const outputs = new Map([
  ['function_call', 'function_call_output'],
  ['custom_tool_call', 'custom_tool_call_output'],
  ['tool_search_call', 'tool_search_output'],
]);
const outputTypes = new Set(outputs.values());
const localHints = ['client_metadata', 'metadata', 'prompt_cache_key', 'prompt_cache_options', 'prompt_cache_retention'];
const fields = new Set([...localHints, 'model', 'instructions', 'input', 'stream', 'store', 'background',
  'conversation', 'previous_response_id', 'temperature', 'top_p', 'max_output_tokens', 'tools', 'tool_choice',
  'parallel_tool_calls', 'reasoning', 'include', 'text', 'truncation', 'service_tier']);

function content(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) throw unsupported();
  const parts = value.map(part => {
    if (['input_text', 'output_text', 'text'].includes(part?.type) && typeof part.text === 'string') {
      return { type: 'text', text: part.text };
    }
    if (part?.type === 'refusal' && typeof part.refusal === 'string') return { type: 'text', text: part.refusal };
    if (part?.type === 'input_image' && typeof part.image_url === 'string' && part.image_url) {
      return { type: 'image_url', image_url: { url: part.image_url, ...(part.detail && { detail: part.detail }) } };
    }
    throw unsupported();
  });
  return parts.every(part => part.type === 'text') ? parts.map(part => part.text).join('\n') : parts;
}

function historyArguments(item) {
  if (item.type === 'function_call' && typeof item.arguments === 'string') return item.arguments;
  if (item.type === 'custom_tool_call' && typeof item.input === 'string') return JSON.stringify({ input: item.input });
  if (item.type === 'tool_search_call' && item.execution === 'client'
    && item.arguments && typeof item.arguments === 'object' && !Array.isArray(item.arguments)) {
    return JSON.stringify(item.arguments);
  }
  throw historyError();
}

function messagesFor(instructions, input) {
  const messages = [];
  if (instructions != null) messages.push({ role: 'system', content: content(instructions) });
  const results = new Map();
  for (const item of input) {
    if (!outputTypes.has(item.type)) continue;
    if (typeof item.call_id !== 'string' || !item.call_id || results.has(item.call_id)) throw historyError();
    results.set(item.call_id, item);
  }
  // Chat requires a single assistant turn followed immediately by all of its tool results.
  let assistant;
  for (const item of input) {
    if (item.encrypted_content || item.encrypted_function_args) throw unsupported();
    if (item.type === 'additional_tools') continue;
    if (outputTypes.has(item.type)) {
      if (results.has(item.call_id)) throw historyError();
      assistant = undefined;
    } else if (outputs.has(item.type)) {
      const result = results.get(item.call_id);
      if (result?.type !== outputs.get(item.type)) throw historyError();
      results.delete(item.call_id);
      if (!assistant) messages.push(assistant = { role: 'assistant', content: null });
      (assistant.tool_calls ??= []).push({ id: item.call_id, type: 'function',
        function: { name: chatToolName(item), arguments: historyArguments(item) } });
      if (result.type === 'tool_search_output' && result.execution !== 'client') throw historyError();
      messages.push({ role: 'tool', tool_call_id: item.call_id,
        content: result.type === 'tool_search_output' ? JSON.stringify(result.tools) : content(result.output) });
    } else if (item.type === 'reasoning') {
      const parts = item.content?.length ? item.content : item.summary;
      if (!Array.isArray(parts) || parts.some(part => !['reasoning_text', 'summary_text', 'text'].includes(part?.type)
        || typeof part.text !== 'string')) throw unsupported();
      if (!parts.length) continue;
      if (!assistant || assistant.tool_calls) messages.push(assistant = { role: 'assistant', content: null });
      assistant.reasoning_content = (assistant.reasoning_content ?? '') + parts.map(part => part.text).join('');
    } else if ((!item.type || item.type === 'message') && ['developer', 'system', 'user', 'assistant'].includes(item.role)) {
      const role = item.role === 'developer' ? 'system' : item.role;
      if (role === 'assistant' && assistant?.content === null && !assistant.tool_calls) {
        assistant.content = content(item.content);
      } else {
        const message = { role, content: content(item.content) };
        messages.push(message);
        assistant = role === 'assistant' ? message : undefined;
      }
    } else throw unsupported();
  }
  if (results.size) throw historyError();
  return messages;
}

export function responsesToChat(request, options = {}) {
  if (request.previous_response_id != null || request.conversation != null || request.store || request.background) {
    throw new ProxyError('RESPONSES_HISTORY_REQUIRED', 400,
      'This route is stateless. Send the full conversation in input with store disabled.');
  }
  if (Object.keys(request).some(key => !fields.has(key))
    || (request.truncation != null && request.truncation !== 'disabled')
    || (request.stream != null && typeof request.stream !== 'boolean')
    || (request.parallel_tool_calls != null && typeof request.parallel_tool_calls !== 'boolean')
    || (request.include != null && (!Array.isArray(request.include)
      || request.include.some(value => value !== 'reasoning.encrypted_content')))
    || Object.keys(request.reasoning ?? {}).some(key => !['effort', 'summary'].includes(key))
    || Object.keys(request.text ?? {}).some(key => key !== 'format')) throw unsupported();
  const input = typeof request.input === 'string' ? [{ role: 'user', content: request.input }] : request.input;
  if (!Array.isArray(input) || input.some(item => !item || typeof item !== 'object' || Array.isArray(item))) {
    throw unsupported();
  }
  const { tools, identities, choice, webSearchDisabled } = chatTools(request, input, options);
  const body = { model: request.model, messages: messagesFor(request.instructions, input), stream: request.stream === true };
  if (!body.messages.length) throw unsupported();
  const omittedOptions = localHints.filter(name => request[name] != null);
  if (request.include?.length) omittedOptions.push('reasoning.encrypted_content');
  if (request.reasoning?.summary != null) omittedOptions.push('reasoning.summary');
  if (body.stream) body.stream_options = { include_usage: true };
  if (request.max_output_tokens != null) body.max_tokens = request.max_output_tokens;
  for (const field of ['temperature', 'top_p', 'service_tier']) {
    if (request[field] != null) body[field] = request[field];
  }
  if (request.reasoning?.effort != null) {
    if (!['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(request.reasoning.effort)) throw unsupported();
    body.reasoning_effort = request.reasoning.effort;
  }
  if (request.text?.format) {
    const { type, ...schema } = request.text.format;
    if (type === 'json_schema') body.response_format = { type, json_schema: schema };
    else if (type === 'json_object' || type === 'text') body.response_format = { type };
    else throw unsupported();
  }
  if (tools.length) {
    body.tools = tools;
    if (choice != null) body.tool_choice = choice;
    if (request.parallel_tool_calls != null) body.parallel_tool_calls = request.parallel_tool_calls;
  }
  return { body, identities, webSearchDisabled, omittedOptions };
}
