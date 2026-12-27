import { ProxyError } from '../../state.mjs';
import { adaptDesktopCache } from '../../claudeCompatibility.mjs';
import { responsesToChat } from './responsesToChat.mjs';
import { createChatOutput } from './chatToResponses.mjs';
import { messagesToChat } from './messagesToChat.mjs';
import { createMessagesOutput } from './chatToMessages.mjs';

// Only an authenticated route can select a conversion. Model names, headers
// supplied by the client and upstream failures never select a different wire.
export function dispatchProtocol(body, { credential, provider, path, claudeRoute, mapped, vision, id, clientModel, maximum }) {
  if (provider === 'm365' && claudeRoute && path.startsWith('/v1/messages')) {
    const { body: request, count } = adaptDesktopCache(body);
    return { body: request, diagnostics: count ? { cacheTtlAdaptations: count } : undefined };
  }
  if (provider !== 'agnes') return { body };
  const codex = credential === 'codex' && !claudeRoute && path === '/v1/responses';
  const claude = credential === 'claude' && mapped && path === '/v1/messages';
  if (!codex && !claude) return { body };

  const adapted = codex
    ? responsesToChat(body, { disableWebSearch: true, maximum })
    : messagesToChat(body, { maximum, vision });
  const request = adapted.body;
  if (request.reasoning_effort != null) {
    request.chat_template_kwargs = { enable_thinking: request.reasoning_effort !== 'none' };
    delete request.reasoning_effort;
  }
  if (Buffer.byteLength(JSON.stringify(request)) > maximum) throw new ProxyError('REQUEST_TOO_LARGE', 413);
  const output = codex ? createChatOutput : createMessagesOutput;
  return {
    body: request,
    endpoint: '/chat/completions',
    output: output(adapted, { id, model: clientModel, maximum, codex }),
    diagnostics: {
      upstreamWire: 'chat',
      ...(adapted.webSearchDisabled && { webSearchDisabled: true }),
      ...(adapted.omittedOptions.length && { omittedOptions: adapted.omittedOptions }),
    },
  };
}
