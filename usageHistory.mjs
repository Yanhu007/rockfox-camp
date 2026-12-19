import { readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ProxyError, writePrivate } from './state.mjs';

const INFERENCE_ACTIONS = new Set(['chat', 'messages', 'responses']);
const DEFAULT_RETENTION_DAYS = 90;
const DEFAULT_MAX_BYTES = 512 * 1024;
const MAX_SEEN_IDS_PER_DAY = 2000;

function historyPath(directory) {
  return join(directory, 'usage-daily.json');
}

function dayKey(isoTimestamp) {
  const ms = Date.parse(isoTimestamp);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10);
}

function emptyStore() {
  return {
    version: 1,
    enabled: true,
    retentionDays: DEFAULT_RETENTION_DAYS,
    maxBytes: DEFAULT_MAX_BYTES,
    days: {},
  };
}

function normalizeStore(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyStore();
  return {
    version: 1,
    enabled: raw.enabled !== false,
    retentionDays: Number.isInteger(raw.retentionDays) && raw.retentionDays >= 7 && raw.retentionDays <= 365
      ? raw.retentionDays
      : DEFAULT_RETENTION_DAYS,
    maxBytes: Number.isInteger(raw.maxBytes) && raw.maxBytes >= 16 * 1024 && raw.maxBytes <= 10 * 1024 * 1024
      ? raw.maxBytes
      : DEFAULT_MAX_BYTES,
    days: raw.days && typeof raw.days === 'object' && !Array.isArray(raw.days) ? raw.days : {},
  };
}

function numberOrZero(value) {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function recordTokens(record) {
  const usage = record?.usage;
  if (!usage || typeof usage !== 'object') return 0;
  return Number.isFinite(usage.totalTokens)
    ? usage.totalTokens
    : numberOrZero(usage.inputTokens) + numberOrZero(usage.outputTokens);
}

function pruneDays(store, nowMs) {
  const cutoffMs = nowMs - store.retentionDays * 24 * 60 * 60_000;
  const cutoffDay = new Date(cutoffMs).toISOString().slice(0, 10);
  for (const key of Object.keys(store.days)) {
    if (key < cutoffDay) delete store.days[key];
  }
}

function enforceByteBudget(store) {
  const sortedKeys = Object.keys(store.days).sort();
  let serialized = JSON.stringify(store);
  while (Buffer.byteLength(serialized, 'utf8') > store.maxBytes && sortedKeys.length > 0) {
    // First drop seenIds on oldest days, then drop oldest days if still over budget.
    let trimmed = false;
    for (const key of sortedKeys) {
      if (Array.isArray(store.days[key]?.seenIds) && store.days[key].seenIds.length > 0) {
        store.days[key].seenIds = [];
        trimmed = true;
        break;
      }
    }
    if (!trimmed) {
      const oldest = sortedKeys.shift();
      delete store.days[oldest];
    }
    serialized = JSON.stringify(store);
  }
  return serialized;
}

export async function readUsageHistoryStore(directory) {
  if (!directory) return emptyStore();
  try {
    const raw = JSON.parse(await readFile(historyPath(directory), 'utf8'));
    return normalizeStore(raw);
  } catch (error) {
    if (error.code === 'ENOENT') return emptyStore();
    return emptyStore();
  }
}

export async function updateUsageHistorySettings(directory, { enabled, retentionDays, maxBytes }) {
  if (!directory) throw new ProxyError('ADMIN_STATE_DIRECTORY_REQUIRED', 503);
  const store = await readUsageHistoryStore(directory);
  if (typeof enabled === 'boolean') store.enabled = enabled;
  if (retentionDays !== undefined) {
    const parsed = Number(retentionDays);
    if (!Number.isInteger(parsed) || parsed < 7 || parsed > 365) {
      throw new ProxyError('INVALID_RETENTION_DAYS', 400);
    }
    store.retentionDays = parsed;
  }
  if (maxBytes !== undefined) {
    const parsed = Number(maxBytes);
    if (!Number.isInteger(parsed) || parsed < 16 * 1024 || parsed > 10 * 1024 * 1024) {
      throw new ProxyError('INVALID_HISTORY_MAX_BYTES', 400);
    }
    store.maxBytes = parsed;
  }
  pruneDays(store, Date.now());
  const serialized = enforceByteBudget(store);
  await writePrivate(historyPath(directory), `${serialized}\n`);
  return summarizeUsageHistory(store, store.retentionDays, Buffer.byteLength(serialized, 'utf8'));
}

export async function clearUsageHistory(directory) {
  if (!directory) throw new ProxyError('ADMIN_STATE_DIRECTORY_REQUIRED', 503);
  const current = await readUsageHistoryStore(directory);
  const cleared = { ...emptyStore(), enabled: current.enabled, retentionDays: current.retentionDays, maxBytes: current.maxBytes };
  try {
    await rm(historyPath(directory), { force: true });
  } catch {}
  if (!current.enabled || current.retentionDays !== DEFAULT_RETENTION_DAYS) {
    await writePrivate(historyPath(directory), `${JSON.stringify(cleared)}\n`);
  }
  return summarizeUsageHistory(cleared, cleared.retentionDays, 0);
}

export async function syncAndReadUsageHistory(directory, auditRecords, { days = 90, now = Date.now() } = {}) {
  const store = await readUsageHistoryStore(directory);
  let dirty = false;
  if (store.enabled && Array.isArray(auditRecords)) {
    for (const record of auditRecords) {
      if (!record || !INFERENCE_ACTIONS.has(record.action)) continue;
      const day = dayKey(record.timestamp);
      if (!day) continue;
      const dedupeId = typeof record.id === 'string' && record.id
        ? record.id
        : `${record.timestamp}|${record.action}|${record.provider || ''}|${record.model || ''}|${record.durationMs ?? ''}`;
      let bucket = store.days[day];
      if (!bucket) {
        bucket = {
          date: day,
          requests: 0,
          successfulRequests: 0,
          failedRequests: 0,
          measuredRequests: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          totalTokens: 0,
          seenIds: [],
        };
        store.days[day] = bucket;
      }
      if (!Array.isArray(bucket.seenIds)) bucket.seenIds = [];
      if (bucket.seenIds.includes(dedupeId)) continue;
      bucket.requests++;
      const isSuccess = record.outcome === 'success';
      if (isSuccess) bucket.successfulRequests++;
      else bucket.failedRequests++;
      if (isSuccess && record.usage && typeof record.usage === 'object') {
        bucket.measuredRequests++;
        bucket.inputTokens += numberOrZero(record.usage.inputTokens);
        bucket.outputTokens += numberOrZero(record.usage.outputTokens);
        bucket.cachedTokens += numberOrZero(record.usage.cachedTokens);
        bucket.totalTokens += recordTokens(record);
      }
      bucket.seenIds.push(dedupeId);
      if (bucket.seenIds.length > MAX_SEEN_IDS_PER_DAY) {
        bucket.seenIds = bucket.seenIds.slice(-MAX_SEEN_IDS_PER_DAY);
      }
      dirty = true;
    }
    pruneDays(store, now);
    if (dirty && directory) {
      const serialized = enforceByteBudget(store);
      await writePrivate(historyPath(directory), `${serialized}\n`);
    }
  }
  let storageBytes = 0;
  if (directory) {
    try {
      storageBytes = (await stat(historyPath(directory))).size;
    } catch {}
  }
  return summarizeUsageHistory(store, days, storageBytes, now);
}

export function summarizeUsageHistory(store, requestedDays = 90, storageBytes = 0, now = Date.now()) {
  const windowDays = Math.min(store.retentionDays, Math.max(1, Math.floor(Number(requestedDays) || 90)));
  const cutoffDay = new Date(now - (windowDays - 1) * 24 * 60 * 60_000).toISOString().slice(0, 10);
  // Only return observed days — never zero-fill uncovered calendar dates.
  const days = Object.keys(store.days)
    .filter(day => day >= cutoffDay)
    .sort()
    .map(day => {
      const entry = store.days[day];
      return {
        date: day,
        requests: entry.requests || 0,
        successfulRequests: entry.successfulRequests || 0,
        failedRequests: entry.failedRequests || 0,
        measuredRequests: entry.measuredRequests || 0,
        inputTokens: entry.measuredRequests ? entry.inputTokens : null,
        outputTokens: entry.measuredRequests ? entry.outputTokens : null,
        cachedTokens: entry.measuredRequests ? entry.cachedTokens : null,
        totalTokens: entry.measuredRequests ? entry.totalTokens : null,
      };
    });
  const totals = days.reduce((acc, day) => {
    acc.requests += day.requests;
    acc.successfulRequests += day.successfulRequests;
    acc.failedRequests += day.failedRequests;
    acc.measuredRequests += day.measuredRequests;
    if (day.measuredRequests) {
      acc.totalTokens += day.totalTokens || 0;
      acc.inputTokens += day.inputTokens || 0;
      acc.outputTokens += day.outputTokens || 0;
      acc.cachedTokens += day.cachedTokens || 0;
    }
    return acc;
  }, {
    requests: 0,
    successfulRequests: 0,
    failedRequests: 0,
    measuredRequests: 0,
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
  });
  return {
    enabled: store.enabled,
    retentionDays: store.retentionDays,
    maxBytes: store.maxBytes,
    storageBytes,
    windowDays,
    coveredDays: days.length,
    uncoveredDays: Math.max(0, windowDays - days.length),
    zeroFilled: false,
    days,
    totals: {
      ...totals,
      totalTokens: totals.measuredRequests ? totals.totalTokens : null,
      inputTokens: totals.measuredRequests ? totals.inputTokens : null,
      outputTokens: totals.measuredRequests ? totals.outputTokens : null,
      cachedTokens: totals.measuredRequests ? totals.cachedTokens : null,
    },
  };
}
