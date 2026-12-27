import { createHash } from 'node:crypto';
import { ProxyError } from '../../state.mjs';

const webSearch = new Set(['web_search', 'web_search_preview', 'web_search_2025_08_26', 'web_search_preview_2025_03_11']);
export const invalidHistory = () => new ProxyError('INVALID_TOOL_HISTORY', 400,
  'Send the complete tool call and its matching output in the input history.');
const invalidTool = () => new ProxyError('UNSUPPORTED_RESPONSES_TOOL', 400,
  'The selected tool or tool choice cannot be represented by this Chat Completions route.');
const searchUnavailable = () => new ProxyError('WEB_SEARCH_UNAVAILABLE', 400,
  'This route cannot perform a required hosted web search. Choose a model with native web search.');

// The same identity must produce the same alias on a later turn, even if the tool list changed.
export function chatToolName({ name, namespace, type }) {
  if (type === 'tool_search' || type === 'tool_search_call') return 'camp__tool_search';
  if (typeof name !== 'string' || !name
    || (namespace != null && (typeof namespace !== 'string' || !namespace))) throw invalidTool();
  if (!namespace && /^[\w-]{1,64}$/.test(name) && !name.startsWith('camp__')) return name;
  const readable = (namespace ? `${namespace}__${name}` : name).replace(/[^\w-]/g, '_').slice(0, 41);
  const suffix = createHash('sha256').update(JSON.stringify([namespace, name])).digest('hex').slice(0, 16);
  return `camp__${readable}_${suffix}`;
}

function definition(tool, name, group) {
  const descriptions = [group?.description, tool.description].filter(Boolean);
  let parameters = tool.parameters ?? { type: 'object', properties: {} };
  if (tool.type === 'custom') {
    const { format } = tool;
    if (format?.type === 'grammar' && typeof format.definition === 'string' && typeof format.syntax === 'string') {
      descriptions.push(`Input grammar (${format.syntax}):\n${format.definition}`);
    } else if (format && format.type !== 'text') throw invalidTool();
    parameters = { type: 'object', properties: { input: { type: 'string' } },
      required: ['input'], additionalProperties: false };
  }
  if (typeof parameters !== 'object' || Array.isArray(parameters)
    || descriptions.some(value => typeof value !== 'string')) throw invalidTool();
  return { type: 'function', function: {
    name, parameters, ...(descriptions.length && { description: descriptions.join('\n\n') }),
    ...(tool.strict != null && { strict: tool.strict }),
  } };
}

export function chatTools(request, input, { disableWebSearch, maximum }) {
  const identities = new Map();
  let webSearchDisabled = false;
  let expandedBytes = 0;
  function add(list, group, loaded = false) {
    if (!Array.isArray(list)) throw invalidTool();
    for (const tool of list) {
      if (!group && tool?.type === 'namespace') {
        if (typeof tool.name !== 'string' || !tool.name
          || (tool.description != null && typeof tool.description !== 'string')) throw invalidTool();
        // Bound expansion before copying one group description into every member.
        if (!Array.isArray(tool.tools) || !tool.tools.length) throw invalidTool();
        expandedBytes += (Buffer.byteLength(tool.name) + Buffer.byteLength(tool.description ?? '')) * tool.tools.length;
        if (expandedBytes > maximum) throw new ProxyError('REQUEST_TOO_LARGE', 413);
        add(tool.tools, tool, loaded);
        continue;
      }
      if (!group && disableWebSearch && webSearch.has(tool?.type)) {
        webSearchDisabled = true;
        continue;
      }
      if (!['function', 'custom', 'tool_search'].includes(tool?.type) || (!loaded && tool.defer_loading)) throw invalidTool();
      const search = tool.type === 'tool_search';
      if (search && (group || tool.execution !== 'client')) throw invalidTool();
      const identity = search ? { type: 'tool_search', execution: 'client' }
        : { type: tool.type, name: tool.name, ...(group && { namespace: group.name }) };
      const alias = chatToolName(identity);
      const converted = definition(tool, alias, group);
      const prior = identities.get(alias);
      if (prior) {
        if (prior.type !== identity.type || prior.namespace !== identity.namespace || prior.name !== identity.name
          || JSON.stringify(prior.definition) !== JSON.stringify(converted)) throw invalidTool();
        continue;
      }
      identities.set(alias, { ...identity, definition: converted });
    }
  }
  add(request.tools ?? []);
  for (const item of input) {
    if (item.type === 'additional_tools') add(item.tools);
    if (item.type === 'tool_search_output') add(item.tools, undefined, true);
  }
  const resolve = specific => {
    const name = chatToolName(specific);
    if (!identities.has(name) || identities.get(name).type !== specific.type) throw invalidTool();
    return name;
  };
  let choice = request.tool_choice;
  if (webSearch.has(choice?.type) || webSearch.has(choice)) throw searchUnavailable();
  if (choice?.type === 'allowed_tools') {
    if (!['auto', 'required'].includes(choice.mode) || !Array.isArray(choice.tools) || !choice.tools.length) throw invalidTool();
    const allowed = new Set();
    for (const tool of choice.tools) {
      if (disableWebSearch && webSearch.has(tool?.type)) webSearchDisabled = true;
      else if (tool && typeof tool === 'object') allowed.add(resolve(tool));
      else throw invalidTool();
    }
    for (const name of identities.keys()) if (!allowed.has(name)) identities.delete(name);
    choice = choice.mode;
  } else if (choice && typeof choice === 'object') {
    choice = { type: 'function', function: { name: resolve(choice) } };
  } else if (choice != null && !['auto', 'none', 'required'].includes(choice)) throw invalidTool();
  const tools = [...identities.values()].map(tool => tool.definition);
  if (choice === 'required' && !tools.length) throw webSearchDisabled ? searchUnavailable() : invalidTool();
  return { tools, identities, choice, webSearchDisabled };
}

const invalidCall = () => new ProxyError('INVALID_UPSTREAM_TOOL_CALL');

export function appendChatCall(calls, delta, ordinal, body, retain) {
  const index = delta?.index ?? (body.stream ? 0 : ordinal);
  if (!Number.isSafeInteger(index) || index < 0 || !delta || typeof delta !== 'object'
    || Array.isArray(delta) || (!body.stream && index !== ordinal)
    || (body.stream && delta.index == null && (calls.size > 1 || ordinal > 0))
    || (delta.type != null && delta.type !== 'function')
    || (delta.function != null && (typeof delta.function !== 'object' || Array.isArray(delta.function)))) throw invalidCall();
  let call = calls.get(index);
  if (!call) {
    if (calls.size && (body.parallel_tool_calls === false || body.tool_choice?.function)) throw invalidCall();
    call = { name: '', arguments: '' };
    calls.set(index, call);
  }
  if (delta.id != null) {
    if (call.id && delta.id !== call.id) throw invalidCall();
    if (!call.id) call.id = retain(delta.id);
  }
  const name = delta.function?.name;
  if (name && name !== call.name) {
    if (call.item) throw invalidCall();
    call.name += retain(name);
  }
  const fragment = retain(delta.function?.arguments ?? '');
  call.arguments += fragment;
  return { call, fragment };
}

export function resolveChatCall(call, identities, callIds, choice) {
  const identity = identities.get(call.name);
  if (!identity || !call.id || callIds.has(call.id) || choice === 'none'
    || (choice?.function && choice.function.name !== call.name)) throw invalidCall();
  callIds.add(call.id);
  return identity;
}

export function parseToolInput(value) {
  let parsed;
  try { parsed = JSON.parse(value); }
  catch { throw invalidCall(); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalidCall();
  return parsed;
}

export function toolArguments(call) {
  const parsed = parseToolInput(call.arguments);
  if (call.type === 'tool_search_call') return { arguments: parsed };
  if (call.type === 'custom_tool_call') {
    if (typeof parsed.input !== 'string' || Object.keys(parsed).length !== 1) {
      throw new ProxyError('INVALID_UPSTREAM_TOOL_CALL');
    }
    return { input: parsed.input };
  }
  return { arguments: call.arguments };
}
