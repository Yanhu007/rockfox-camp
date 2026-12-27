import { ProxyError } from '../../state.mjs';
import { chatToolName, chatTools, invalidHistory } from './chatTools.mjs';

const unsupported = () => new ProxyError('UNSUPPORTED_MESSAGES_INPUT', 400,
  'This message, content block or option cannot be represented by this Chat Completions route.');
const invalidTool = () => new ProxyError('UNSUPPORTED_MESSAGES_TOOL', 400,
  'This route accepts client-executed tools with an object input schema.');
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const named = value => typeof value === 'string' && value.trim().length > 0;
const fields = new Set(['model', 'system', 'messages', 'stream', 'max_tokens', 'temperature', 'top_p',
  'stop_sequences', 'tools', 'tool_choice', 'thinking', 'output_config', 'cache_control', 'metadata', 'service_tier']);

function toolOptions(request, omitted, maximum) {
  const names = new Set();
  if (request.tools != null && !Array.isArray(request.tools)) throw invalidTool();
  const tools = (request.tools ?? []).map(tool => {
    if (!object(tool) || (tool.type != null && tool.type !== 'custom') || !named(tool.name) || names.has(tool.name)
      || (tool.description != null && typeof tool.description !== 'string')
      || !object(tool.input_schema) || tool.input_schema.type !== 'object'
      || (tool.strict != null && typeof tool.strict !== 'boolean') || tool.defer_loading
      || Object.keys(tool).some(key => !['type', 'name', 'description', 'input_schema', 'strict',
        'cache_control', 'defer_loading'].includes(key))) throw invalidTool();
    if (tool.cache_control != null) omitted.add('cache_control');
    names.add(tool.name);
    return { type: 'function', name: tool.name, description: tool.description,
      parameters: tool.input_schema, strict: tool.strict };
  });
  const selected = request.tool_choice;
  let choice;
  if (selected != null) {
    if (!object(selected) || Object.keys(selected).some(key => !['type', 'name', 'disable_parallel_tool_use'].includes(key))
      || (selected.disable_parallel_tool_use != null && typeof selected.disable_parallel_tool_use !== 'boolean')
      || (selected.type !== 'tool' && selected.name != null)) throw invalidTool();
    if (selected.type === 'tool' && names.has(selected.name)) choice = { type: 'function', name: selected.name };
    else if (selected.type === 'any' && tools.length) choice = 'required';
    else if (['auto', 'none'].includes(selected.type)) choice = selected.type;
    else throw invalidTool();
  }
  const result = chatTools({ tools, tool_choice: choice }, [], { maximum });
  const options = {};
  if (tools.length) {
    options.tools = result.tools;
    if (result.choice) options.tool_choice = result.choice;
    if (selected?.disable_parallel_tool_use != null) options.parallel_tool_calls = !selected.disable_parallel_tool_use;
  }
  return { options, identities: result.identities };
}

function imageUrl(source) {
  if (source?.type === 'url' && typeof source.url === 'string' && /^https?:\/\/\S+$/i.test(source.url)) return source.url;
  if (source?.type === 'base64' && /^image\/(?:jpeg|png|gif|webp)$/.test(source.media_type)
    && typeof source.data === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(source.data)) {
    return `data:${source.media_type};base64,${source.data}`;
  }
  throw unsupported();
}

function history(request, omitted, vision) {
  const messages = [];
  const pending = new Set();
  const seen = new Set();
  function blocks(value) {
    if (typeof value === 'string') return [{ type: 'text', text: value }];
    if (!Array.isArray(value) || value.some(block => !object(block))) throw unsupported();
    if (value.some(block => block.cache_control != null)) omitted.add('cache_control');
    return value;
  }
  function content(parts, images, error = false) {
    const converted = parts.map(block => {
      if (block.type === 'text' && typeof block.text === 'string' && !block.citations?.length) {
        return { type: 'text', text: block.text };
      }
      if (images && block.type === 'image' && vision !== false) {
        return { type: 'image_url', image_url: { url: imageUrl(block.source) } };
      }
      throw unsupported();
    });
    if (error) converted.unshift({ type: 'text', text: 'Tool error:' });
    return converted.every(part => part.type === 'text') ? converted.map(part => part.text).join('\n') : converted;
  }
  if (request.system != null) messages.push({ role: 'system', content: content(blocks(request.system), false) });
  for (const message of request.messages) {
    if (!object(message) || !['user', 'assistant', 'system'].includes(message.role)
      || Object.keys(message).some(key => !['role', 'content', 'cache_control'].includes(key))) throw unsupported();
    if (message.cache_control != null) omitted.add('cache_control');
    const parts = blocks(message.content);
    if (!parts.length) throw unsupported();
    const { role } = message;
    if (role === 'user') {
      // Chat requires every result immediately after the assistant's calls, before new user content.
      let offset = 0;
      for (const block of parts) {
        if (block.type !== 'tool_result') break;
        if (!pending.delete(block.tool_use_id) || (block.is_error != null && typeof block.is_error !== 'boolean')) {
          throw invalidHistory();
        }
        messages.push({ role: 'tool', tool_call_id: block.tool_use_id,
          content: content(blocks(block.content ?? ''), true, block.is_error) });
        offset++;
      }
      if (pending.size || parts.slice(offset).some(block => block.type === 'tool_result')) throw invalidHistory();
      if (offset < parts.length) messages.push({ role, content: content(parts.slice(offset), true) });
      continue;
    }
    if (pending.size) throw invalidHistory();
    const text = [];
    const calls = [];
    const thinking = [];
    for (const block of parts) {
      if (role === 'assistant' && block.type === 'tool_use') {
        if (!named(block.id) || seen.has(block.id) || !named(block.name) || !object(block.input)
          || (block.caller != null && block.caller.type !== 'direct')) throw invalidHistory();
        seen.add(block.id);
        pending.add(block.id);
        calls.push({ type: 'function', id: block.id,
          function: { name: chatToolName(block), arguments: JSON.stringify(block.input) } });
      } else if (role === 'assistant' && block.type === 'thinking') {
        if (typeof block.thinking !== 'string' || block.signature) throw unsupported();
        thinking.push(block.thinking);
      } else text.push(block);
    }
    if (!text.length && !calls.length) throw unsupported();
    messages.push({ role, content: text.length ? content(text, false) : null,
      ...(calls.length && { tool_calls: calls }), ...(thinking.length && { reasoning_content: thinking.join('') }) });
  }
  if (pending.size) throw invalidHistory();
  return messages;
}

export function messagesToChat(request, { maximum, vision } = {}) {
  if (Object.keys(request).some(key => !fields.has(key)) || !Array.isArray(request.messages) || !request.messages.length
    || !Number.isSafeInteger(request.max_tokens) || request.max_tokens < 1
    || (request.stream != null && typeof request.stream !== 'boolean')
    || (request.service_tier != null && request.service_tier !== 'auto')
    || (request.temperature != null && !Number.isFinite(request.temperature))
    || (request.top_p != null && !Number.isFinite(request.top_p))
    || (request.stop_sequences != null && (!Array.isArray(request.stop_sequences)
      || request.stop_sequences.length > 4 || !request.stop_sequences.every(named)))) throw unsupported();
  const omitted = new Set(['cache_control', 'metadata', 'service_tier'].filter(key => request[key] != null));
  const { options, identities } = toolOptions(request, omitted, maximum);
  const body = { model: request.model, messages: history(request, omitted, vision),
    max_tokens: request.max_tokens, stream: request.stream === true, ...options };
  if (body.stream) body.stream_options = { include_usage: true };
  if (request.stop_sequences?.length) body.stop = request.stop_sequences;
  for (const key of ['temperature', 'top_p']) if (request[key] != null) body[key] = request[key];
  const { thinking, output_config: output } = request;
  if (output != null) {
    if (!object(output) || Object.keys(output).some(key => key !== 'effort')
      || (output.effort != null && !['low', 'medium', 'high', 'xhigh', 'max'].includes(output.effort))) throw unsupported();
    if (output.effort != null) {
      body.reasoning_effort = output.effort;
      omitted.add('output_config.effort');
    }
  }
  if (thinking != null) {
    if (!object(thinking) || !['enabled', 'adaptive', 'disabled'].includes(thinking.type)
      || Object.keys(thinking).some(key => !['type', 'budget_tokens', 'display'].includes(key))
      || (thinking.display != null && !['summarized', 'omitted'].includes(thinking.display))
      || (thinking.budget_tokens != null && (thinking.type !== 'enabled'
        || !Number.isSafeInteger(thinking.budget_tokens) || thinking.budget_tokens <= 0
        || thinking.budget_tokens >= request.max_tokens))) throw unsupported();
    body.reasoning_effort = thinking.type === 'disabled' ? 'none' : 'auto';
    if (thinking.budget_tokens != null) omitted.add('thinking.budget_tokens');
    if (thinking.type === 'adaptive') omitted.add('thinking.adaptive');
  }
  return { body, identities, omittedOptions: [...omitted],
    showThinking: thinking?.type !== 'disabled' && thinking?.display !== 'omitted' };
}
