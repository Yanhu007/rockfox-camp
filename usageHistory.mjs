import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { ProxyError, writePrivate } from './state.mjs';

const INFERENCE_ACTIONS = new Set(['chat', 'messages', 'responses']);
const DEFAULT_RETENTION_DAYS = 90;
const DEFAULT_MAX_BYTES = 512 * 1024;
const pending = new Map();

function serialize(directory, operation) {
  const prior = pending.get(directory) || Promise.resolve();
  const run = prior.then(operation, operation);
  pending.set(directory, run);
  return run.finally(() => {
    if (pending.get(directory) === run) pending.delete(directory);
  });
}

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
    version: 2,
    cursor: { time: -1, ids: [] },
    excludedThrough: -1,
    enabled: true,
    retentionDays: DEFAULT_RETENTION_DAYS,
    maxBytes: DEFAULT_MAX_BYTES,
    days: {},
  };
}

function normalizeStore(raw) {
  if (![1, 2].includes(raw?.version) || !raw.days || typeof raw.days !== 'object'
    || Array.isArray(raw.days) || (raw.version === 2 && (!Number.isSafeInteger(raw.cursor?.time)
      || !Array.isArray(raw.cursor.ids) || !Number.isSafeInteger(raw.excludedThrough)))) {
    throw new ProxyError('INVALID_USAGE_HISTORY', 500);
  }
  // V1 retained a lossy tail of IDs. Preserve its counts without replaying the same logs.
  const legacy = raw.version === 1 && Object.keys(raw.days).length > 0;
  for (const entry of Object.values(raw.days)) delete entry.seenIds;
  return {
    version: 2,
    cursor: raw.cursor || { time: -1, ids: [] },
    excludedThrough: legacy ? Date.now() : raw.excludedThrough ?? -1,
    legacyCounts: legacy || raw.legacyCounts === true,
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
  const cutoffMs = nowMs - (store.retentionDays - 1) * 24 * 60 * 60_000;
  const cutoffDay = new Date(cutoffMs).toISOString().slice(0, 10);
  for (const key of Object.keys(store.days)) {
    if (key < cutoffDay) delete store.days[key];
  }
}

function enforceByteBudget(store) {
  const sortedKeys = Object.keys(store.days).sort();
  let serialized = JSON.stringify(store);
  while (Buffer.byteLength(serialized, 'utf8') + 1 > store.maxBytes) {
    if (sortedKeys.length <= 1) throw new ProxyError('HISTORY_STORAGE_LIMIT', 409);
    delete store.days[sortedKeys.shift()];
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
    if (error instanceof SyntaxError) throw new ProxyError('INVALID_USAGE_HISTORY', 500);
    throw error;
  }
}

export function updateUsageHistorySettings(directory, settings) {
  return serialize(directory, () => changeSettings(directory, settings));
}

async function changeSettings(directory, { enabled, retentionDays, maxBytes }) {
  if (!directory) throw new ProxyError('ADMIN_STATE_DIRECTORY_REQUIRED', 503);
  const store = await readUsageHistoryStore(directory);
  if (typeof enabled === 'boolean' && enabled !== store.enabled) {
    store.enabled = enabled;
    store.excludedThrough = Math.max(store.excludedThrough, Date.now());
  }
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
  return summarizeUsageHistory(store, store.retentionDays, Buffer.byteLength(serialized, 'utf8') + 1);
}

export function clearUsageHistory(directory) {
  return serialize(directory, async () => {
    if (!directory) throw new ProxyError('ADMIN_STATE_DIRECTORY_REQUIRED', 503);
    const current = await readUsageHistoryStore(directory);
    const cleared = { ...emptyStore(), enabled: current.enabled, retentionDays: current.retentionDays,
      maxBytes: current.maxBytes, excludedThrough: Math.max(Date.now(), current.cursor.time, current.excludedThrough) };
    const bytes = `${JSON.stringify(cleared)}\n`;
    await writePrivate(historyPath(directory), bytes);
    return summarizeUsageHistory(cleared, cleared.retentionDays, Buffer.byteLength(bytes));
  });
}

export function syncAndReadUsageHistory(directory, auditRecords, options = {}) {
  return serialize(directory, () => ingest(directory, auditRecords, options));
}

async function ingest(directory, auditRecords, { days = 90, now = Date.now() }) {
  const store = await readUsageHistoryStore(directory);
  const count = Object.keys(store.days).length;
  pruneDays(store, now);
  let dirty = count !== Object.keys(store.days).length;
  if (store.enabled && Array.isArray(auditRecords)) {
    // The audit reader replays an overlapping, time-ordered window. Only the
    // last millisecond needs tie breakers; pruning a day never rewinds the cursor.
    const ids = new Set(store.cursor.ids);
    const seen = new Set();
    for (const record of auditRecords.filter(r => INFERENCE_ACTIONS.has(r?.action))
      .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))) {
      const time = Date.parse(record.timestamp);
      if (!Number.isFinite(time) || time > now || time <= store.excludedThrough || time < store.cursor.time) continue;
      const day = dayKey(record.timestamp);
      const id = createHash('sha256').update(record.id || JSON.stringify(record)).digest('hex').slice(0, 24);
      if (seen.has(id)) continue;
      seen.add(id);
      if (time > store.cursor.time) {
        ids.clear();
        store.cursor.time = time;
      }
      if (ids.has(id)) continue;
      ids.add(id);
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
        };
        store.days[day] = bucket;
      }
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
      dirty = true;
    }
    store.cursor.ids = [...ids];
    pruneDays(store, now);
  }
  if (dirty && directory) {
    const serialized = enforceByteBudget(store);
    await writePrivate(historyPath(directory), `${serialized}\n`);
  }
  let storageBytes = 0;
  if (directory) {
    try {
      storageBytes = (await stat(historyPath(directory))).size;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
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
    legacyCounts: store.legacyCounts === true,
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
