export function adaptDesktopCache(body) {
  let count = 0;
  const marker = value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || value.cache_control?.ttl !== '1h') return value;
    count++;
    return { ...value, cache_control: { ...value.cache_control, ttl: '5m' } };
  };
  const blocks = value => Array.isArray(value) ? value.map(block => {
    const adapted = marker(block);
    return adapted?.type === 'tool_result'
      ? { ...adapted, content: blocks(adapted.content) } : adapted;
  }) : value;
  const adapted = marker(body);
  return {
    body: { ...adapted,
      ...(Array.isArray(body.system) ? { system: blocks(body.system) } : {}),
      ...(Array.isArray(body.tools) ? { tools: body.tools.map(marker) } : {}),
      ...(Array.isArray(body.messages) ? { messages: body.messages.map(message =>
        message && typeof message === 'object'
          ? { ...marker(message), content: blocks(message.content) } : message) } : {}),
    },
    count,
  };
}
