const INFERENCE_ACTIONS = new Set(['responses', 'chat', 'messages']);

function number(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function pick(...values) {
  for (const value of values) {
    const numeric = number(value);
    if (numeric !== undefined) return numeric;
  }
  return undefined;
}

function compactUsage(values) {
  const usage = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
  if (!Object.keys(usage).length) return undefined;
  if (usage.totalTokens === undefined
    && usage.inputTokens !== undefined
    && usage.outputTokens !== undefined) {
    usage.totalTokens = usage.inputTokens + usage.outputTokens;
  }
  return usage;
}

export function normalizeInferenceUsage(payload, action) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  if (action === 'responses') {
    const raw = payload.response?.usage || payload.usage;
    if (!raw || typeof raw !== 'object') return undefined;
    return compactUsage({
      inputTokens: pick(raw.input_tokens, raw.prompt_tokens),
      outputTokens: pick(raw.output_tokens, raw.completion_tokens),
      cachedTokens: pick(raw.input_tokens_details?.cached_tokens, raw.prompt_tokens_details?.cached_tokens),
      cacheWriteTokens: pick(
        raw.input_tokens_details?.cache_write_tokens,
        raw.prompt_tokens_details?.cache_write_tokens,
      ),
      reasoningTokens: pick(raw.output_tokens_details?.reasoning_tokens,
        raw.completion_tokens_details?.reasoning_tokens),
      totalTokens: pick(raw.total_tokens),
    });
  }
  if (action === 'chat') {
    const raw = payload.usage;
    if (!raw || typeof raw !== 'object') return undefined;
    return compactUsage({
      inputTokens: pick(raw.prompt_tokens, raw.input_tokens),
      outputTokens: pick(raw.completion_tokens, raw.output_tokens),
      cachedTokens: pick(raw.prompt_tokens_details?.cached_tokens, raw.input_tokens_details?.cached_tokens),
      cacheWriteTokens: pick(raw.prompt_tokens_details?.cache_write_tokens,
        raw.input_tokens_details?.cache_write_tokens),
      reasoningTokens: pick(raw.completion_tokens_details?.reasoning_tokens,
        raw.output_tokens_details?.reasoning_tokens),
      totalTokens: pick(raw.total_tokens),
    });
  }
  if (action === 'messages') {
    const raw = payload.usage || payload.message?.usage;
    if (!raw || typeof raw !== 'object') return undefined;
    const nestedCacheParts = raw.cache_creation && typeof raw.cache_creation === 'object'
      ? [number(raw.cache_creation.ephemeral_5m_input_tokens),
        number(raw.cache_creation.ephemeral_1h_input_tokens)].filter(value => value !== undefined)
      : [];
    const nestedCacheWrite = nestedCacheParts.length
      ? nestedCacheParts.reduce((total, value) => total + value, 0)
      : undefined;
    return compactUsage({
      inputTokens: pick(raw.input_tokens, raw.prompt_tokens),
      outputTokens: pick(raw.output_tokens, raw.completion_tokens),
      cachedTokens: pick(raw.cache_read_input_tokens, raw.input_tokens_details?.cached_tokens),
      cacheWriteTokens: pick(raw.cache_creation_input_tokens,
        nestedCacheWrite,
        raw.input_tokens_details?.cache_write_tokens),
      reasoningTokens: pick(raw.output_tokens_details?.reasoning_tokens),
      totalTokens: pick(raw.total_tokens),
    });
  }
  return undefined;
}

export function hasInferenceDelta(payload, action) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  if (action === 'responses') {
    return payload.type === 'response.output_text.delta'
      || payload.type === 'response.refusal.delta'
      || payload.type === 'response.reasoning_summary_text.delta';
  }
  if (action === 'chat') {
    return Array.isArray(payload.choices)
      && payload.choices.some(choice =>
        typeof choice?.delta?.content === 'string'
        || typeof choice?.delta?.reasoning_content === 'string'
        || Array.isArray(choice?.delta?.tool_calls)
        && choice.delta.tool_calls.length > 0);
  }
  if (action === 'messages') {
    return payload.type === 'content_block_delta'
      && (typeof payload.delta?.text === 'string'
        || typeof payload.delta?.thinking === 'string'
        || typeof payload.delta?.partial_json === 'string');
  }
  return false;
}

export function createStreamUsageCapture(action) {
  let usage;
  let firstTokenAt;
  return {
    observe(payload, timestamp = Date.now()) {
      if (firstTokenAt === undefined && hasInferenceDelta(payload, action)) firstTokenAt = timestamp;
      const next = normalizeInferenceUsage(payload, action);
      if (next) usage = { ...usage, ...next };
    },
    snapshot() {
      usage = compactUsage(usage || {});
      return {
        ...(usage ? { usage } : {}),
        ...(firstTokenAt === undefined ? {} : { firstTokenAt }),
      };
    },
  };
}

function percentile(values, fraction) {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
}

function safeSum(items, field) {
  return items.reduce((total, item) => total + (number(item?.usage?.[field]) || 0), 0);
}

function roundedRate(numerator, denominator) {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null;
  return Math.round(numerator / denominator * 1000) / 10;
}

function outputTokenRate(record) {
  const outputTokens = number(record?.usage?.outputTokens);
  if (!Number.isFinite(record?.durationMs) || record.durationMs <= 0 || outputTokens === undefined) return null;
  const generationMs = Number.isFinite(record.firstTokenMs)
    ? Math.max(1, record.durationMs - record.firstTokenMs)
    : record.durationMs;
  return outputTokens / generationMs * 1000;
}

function rangeHours(range) {
  return { '1h': 1, '24h': 24, '7d': 168, '30d': 720 }[range];
}

function cacheRate(rows) {
  let hits = 0;
  let inputs = 0;
  for (const { action, usage } of rows) {
    if (number(usage.cachedTokens) === undefined || number(usage.inputTokens) === undefined) continue;
    hits += usage.cachedTokens;
    inputs += usage.inputTokens;
    // Native Messages reports uncached input separately from cache reads and writes.
    if (action === 'messages') inputs += usage.cachedTokens + (number(usage.cacheWriteTokens) || 0);
  }
  return roundedRate(hits, inputs);
}

function timeline(records, range, now) {
  const hours = rangeHours(range);
  const bucketMs = range === '1h'
    ? 10 * 60_000
    : range === '24h' ? 60 * 60_000 : 24 * 60 * 60_000;
  const bucketCount = Math.ceil(hours * 60 * 60_000 / bucketMs);
  return Array.from({ length: bucketCount }, (_, index) => {
    const start = now - (bucketCount - index) * bucketMs;
    const rows = records.filter(record => {
      const timestamp = Date.parse(record.timestamp);
      return timestamp >= start && (timestamp < start + bucketMs || (index === bucketCount - 1 && timestamp === now));
    });
    return {
      timestamp: new Date(start).toISOString(),
      requests: rows.length,
      successfulRequests: rows.filter(record => record.outcome === 'success').length,
      cacheHitRate: cacheRate(rows),
      totalTokens: rows.reduce((sum, { usage }) => sum + (usage.totalTokens
        ?? ((usage.inputTokens || 0) + (usage.outputTokens || 0))), 0),
      inputTokens: safeSum(rows, 'inputTokens'),
      outputTokens: safeSum(rows, 'outputTokens'),
    };
  });
}

export function summarizeInferenceUsage(records, range = '24h', now = Date.now(), trendModel = '') {
  const hours = rangeHours(range);
  if (!hours) throw new TypeError('Unsupported usage range');
  const cutoff = now - hours * 60 * 60_000;
  const all = records.filter(record =>
    INFERENCE_ACTIONS.has(record.action)
    && Number.isFinite(Date.parse(record.timestamp))
    && Date.parse(record.timestamp) >= cutoff && Date.parse(record.timestamp) <= now);
  const successful = all.filter(record => record.outcome === 'success');
  const measured = successful.filter(record => record.usage && typeof record.usage === 'object');
  const trend = trendModel ? measured.filter(record => record.model === trendModel) : measured;
  const inputTokens = measured.length ? safeSum(measured, 'inputTokens') : null;
  const outputTokens = measured.length ? safeSum(measured, 'outputTokens') : null;
  const cachedTokens = measured.length ? safeSum(measured, 'cachedTokens') : null;
  const cacheWriteTokens = measured.length ? safeSum(measured, 'cacheWriteTokens') : null;
  const reasoningTokens = measured.length ? safeSum(measured, 'reasoningTokens') : null;
  const totalTokens = measured.length
    ? measured.some(record => record.usage.totalTokens !== undefined)
      ? safeSum(measured, 'totalTokens')
      : (inputTokens || 0) + (outputTokens || 0)
    : null;
  const durations = successful.map(record => record.durationMs).filter(Number.isFinite);
  const firstTokens = successful.map(record => record.firstTokenMs).filter(Number.isFinite);
  const outputRates = measured.map(outputTokenRate).filter(Number.isFinite);
  const models = new Map();
  const protocols = new Map();
  for (const record of measured) {
    if (!record.model) continue;
    const account = record.providerAccount || record.githubAccount || 'default';
    const modelKey = `${record.provider || 'unknown'}/${account}/${record.model || 'unknown'}`;
    const model = models.get(modelKey) || {
      provider: record.provider || null,
      providerAccount: record.providerAccount || record.githubAccount || null,
      githubAccount: record.githubAccount || null,
      model: record.model || 'unknown',
      samples: [],
      requests: 0,
      measuredRequests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      durations: [],
      outputRates: [],
    };
    model.requests++;
    model.samples.push(record);
    model.measuredRequests++;
    model.inputTokens += number(record.usage.inputTokens) || 0;
    model.outputTokens += number(record.usage.outputTokens) || 0;
    model.cachedTokens += number(record.usage.cachedTokens) || 0;
    model.cacheWriteTokens += number(record.usage.cacheWriteTokens) || 0;
    model.reasoningTokens += number(record.usage.reasoningTokens) || 0;
    model.totalTokens += number(record.usage.totalTokens)
      || (number(record.usage.inputTokens) || 0) + (number(record.usage.outputTokens) || 0);
    if (Number.isFinite(record.durationMs)) model.durations.push(record.durationMs);
    const rate = outputTokenRate(record);
    if (rate !== null) model.outputRates.push(rate);
    models.set(modelKey, model);

    const protocol = protocols.get(record.action) || { protocol: record.action, requests: 0, tokens: 0 };
    protocol.requests++;
    protocol.tokens += number(record.usage.totalTokens)
      || (number(record.usage.inputTokens) || 0) + (number(record.usage.outputTokens) || 0);
    protocols.set(record.action, protocol);
  }
  const byModel = [...models.values()].map(model => ({
    provider: model.provider,
    providerAccount: model.providerAccount,
    githubAccount: model.githubAccount,
    model: model.model,
    requests: model.requests,
    measuredRequests: model.measuredRequests,
    inputTokens: model.inputTokens,
    outputTokens: model.outputTokens,
    cachedTokens: model.cachedTokens,
    cacheHitRate: cacheRate(model.samples),
    cacheWriteTokens: model.cacheWriteTokens,
    reasoningTokens: model.reasoningTokens,
    totalTokens: model.totalTokens,
    averageLatencyMs: model.durations.length
      ? Math.round(model.durations.reduce((sum, duration) => sum + duration, 0) / model.durations.length)
      : null,
    p95LatencyMs: percentile(model.durations, 0.95),
    averageOutputTokensPerSecond: model.outputRates.length
      ? Math.round(
        model.outputRates.reduce((sum, rate) => sum + rate, 0) / model.outputRates.length * 10,
      ) / 10
      : null,
  })).sort((left, right) => right.totalTokens - left.totalTokens || right.requests - left.requests);

  return {
    range,
    since: new Date(cutoff).toISOString(),
    until: new Date(now).toISOString(),
    totalRequests: all.length,
    successfulRequests: successful.length,
    failedRequests: all.length - successful.length,
    measuredRequests: measured.length,
    unknownUsageRequests: successful.length - measured.length,
    coveragePercent: roundedRate(measured.length, successful.length),
    clientRequests: all.filter(record => record.requestSource === 'client').length,
    adminRequests: all.filter(record => record.requestSource === 'admin').length,
    inputTokens,
    outputTokens,
    cachedTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
    cacheHitRate: cacheRate(measured),
    averageLatencyMs: durations.length
      ? Math.round(durations.reduce((sum, duration) => sum + duration, 0) / durations.length)
      : null,
    p95LatencyMs: percentile(durations, 0.95),
    firstTokenP95Ms: percentile(firstTokens, 0.95),
    averageOutputTokensPerSecond: outputRates.length
      ? Math.round(outputRates.reduce((sum, rate) => sum + rate, 0) / outputRates.length * 10) / 10
      : null,
    byModel,
    byProtocol: [...protocols.values()].sort((left, right) => right.tokens - left.tokens),
    timeline: timeline(measured, range, now),
    ...(trendModel ? { modelTrend: {
      model: trendModel, range, cacheHitRate: cacheRate(trend), timeline: timeline(trend, range, now),
    } } : {}),
  };
}
