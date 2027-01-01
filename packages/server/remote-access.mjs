import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { ProxyError, writePrivate } from '../../state.mjs';
import { isProviderId } from '../../providerRegistry.mjs';

const STATE_FILE = 'remote-access.json';
const KEY_PREFIX = 'rk_';
const PUBLIC_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const PROVIDER_RE = /^[a-z][a-z0-9-]{0,49}$/;
const ACCOUNT_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,98}[A-Za-z0-9])?$/;
const KEY_ID_RE = /^rkey-[1-9]\d*$/;
const VALID_MODES = new Set(['local', 'lan', 'public']);

function hashKey(salt, rawKey) {
  return createHash('sha256').update(`${salt}:${rawKey}`, 'utf8').digest('hex');
}

function keyPreview(rawKey) {
  return `${rawKey.slice(0, 7)}...${rawKey.slice(-4)}`;
}

function defaultState() {
  return {
    version: 1,
    config: {
      enabled: false,
      mode: 'local',
      listenHost: '127.0.0.1',
      listenPort: 18190,
      publicUrl: null,
      tlsCertPath: null,
      tlsKeyPath: null,
      maxConcurrent: null,
      publishedModels: [],
    },
    nextKeyNumber: 1,
    keys: [],
    revokedKeyIds: [],
    quotas: {},
  };
}

function positiveIntOrNull(value, code = 'INVALID_REMOTE_CONFIG') {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1 || num > 1_000_000) {
    throw new ProxyError(code, 400);
  }
  return num;
}

function validatePublicUrl(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > 256) {
    throw new ProxyError('INVALID_REMOTE_PUBLIC_URL', 400);
  }
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new ProxyError('INVALID_REMOTE_PUBLIC_URL', 400);
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password
    || (parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw new ProxyError('INVALID_REMOTE_PUBLIC_URL', 400, 'Public URL must be a bare https:// origin.');
  }
  return parsed.origin;
}

function validateListenHost(value) {
  if (value === undefined || value === null || value === '') return '127.0.0.1';
  if (typeof value !== 'string' || value.length > 253) {
    throw new ProxyError('INVALID_REMOTE_CONFIG', 400);
  }
  const trimmed = value.trim();
  if (!/^[A-Za-z0-9.:\-[\]]+$/.test(trimmed)) {
    throw new ProxyError('INVALID_REMOTE_CONFIG', 400);
  }
  return trimmed;
}

function validateListenPort(value) {
  if (value === undefined || value === null || value === '') return 18190;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ProxyError('INVALID_REMOTE_CONFIG', 400);
  }
  return port;
}

export function validatePublishedModels(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list) || list.length > 500) {
    throw new ProxyError('INVALID_PUBLISHED_MODELS', 400);
  }
  const seen = new Set();
  const normalized = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ProxyError('INVALID_PUBLISHED_MODELS', 400);
    }
    const { publicId, provider, account, modelId } = item;
    if (typeof publicId !== 'string' || !PUBLIC_ID_RE.test(publicId)
      || typeof provider !== 'string' || (!isProviderId(provider) && !PROVIDER_RE.test(provider))
      || typeof account !== 'string' || !ACCOUNT_RE.test(account)
      || typeof modelId !== 'string' || !modelId || modelId.length > 200 || modelId.includes('/')) {
      throw new ProxyError('INVALID_PUBLISHED_MODELS', 400);
    }
    const lower = publicId.toLowerCase();
    if (seen.has(lower)) {
      throw new ProxyError('DUPLICATE_PUBLIC_MODEL_ID', 400);
    }
    seen.add(lower);
    normalized.push({ publicId, provider, account, modelId });
  }
  return normalized;
}

function validateConfig(input, previous = defaultState().config) {
  const mode = input.mode !== undefined ? input.mode : previous.mode;
  if (typeof mode !== 'string' || !VALID_MODES.has(mode)) {
    throw new ProxyError('INVALID_REMOTE_CONFIG', 400);
  }
  if (input.enabled === true && mode === 'local') {
    throw new ProxyError('INVALID_REMOTE_CONFIG', 400, 'Specify mode "lan" or "public" when enabling remote access.');
  }
  const enabled = mode === 'local' ? false : (input.enabled !== undefined ? Boolean(input.enabled) : previous.enabled);
  const listenHost = input.listenHost !== undefined ? validateListenHost(input.listenHost) : previous.listenHost;
  const listenPort = input.listenPort !== undefined ? validateListenPort(input.listenPort) : previous.listenPort;
  const publicUrl = input.publicUrl !== undefined ? validatePublicUrl(input.publicUrl) : previous.publicUrl;
  const tlsCertPath = input.tlsCertPath !== undefined
    ? (input.tlsCertPath ? String(input.tlsCertPath).trim() : null)
    : previous.tlsCertPath;
  const tlsKeyPath = input.tlsKeyPath !== undefined
    ? (input.tlsKeyPath ? String(input.tlsKeyPath).trim() : null)
    : previous.tlsKeyPath;
  if ((tlsCertPath && !tlsKeyPath) || (!tlsCertPath && tlsKeyPath)) {
    throw new ProxyError('INVALID_REMOTE_TLS_CONFIG', 400, 'Both tlsCertPath and tlsKeyPath must be provided together.');
  }
  const maxConcurrent = input.maxConcurrent !== undefined
    ? positiveIntOrNull(input.maxConcurrent)
    : previous.maxConcurrent;
  const publishedModels = input.publishedModels !== undefined
    ? validatePublishedModels(input.publishedModels)
    : previous.publishedModels;
  if (enabled && !publicUrl) {
    throw new ProxyError('REMOTE_PUBLIC_URL_REQUIRED', 400, 'An https:// public URL is required when enabling remote access.');
  }
  return {
    enabled,
    mode,
    listenHost,
    listenPort,
    publicUrl,
    tlsCertPath,
    tlsKeyPath,
    maxConcurrent,
    publishedModels,
  };
}

function validateStoredState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.version !== 1) {
    throw new ProxyError('INVALID_REMOTE_ACCESS_STATE', 500);
  }
  const config = validateConfig(raw.config || {}, defaultState().config);
  if (!Number.isInteger(raw.nextKeyNumber) || raw.nextKeyNumber < 1) {
    throw new ProxyError('INVALID_REMOTE_ACCESS_STATE', 500);
  }
  if (!Array.isArray(raw.keys) || !Array.isArray(raw.revokedKeyIds)) {
    throw new ProxyError('INVALID_REMOTE_ACCESS_STATE', 500);
  }
  const revokedSet = new Set(raw.revokedKeyIds);
  const seenKeyIds = new Set();
  const keys = [];
  for (const item of raw.keys) {
    if (!item || typeof item !== 'object' || Array.isArray(item)
      || typeof item.id !== 'string' || !KEY_ID_RE.test(item.id)
      || seenKeyIds.has(item.id)
      || typeof item.name !== 'string' || !item.name || item.name.length > 80
      || !['active', 'revoked'].includes(item.status)) {
      throw new ProxyError('INVALID_REMOTE_ACCESS_STATE', 500);
    }
    seenKeyIds.add(item.id);
    const isRevoked = item.status === 'revoked' || revokedSet.has(item.id);
    if (!isRevoked && (typeof item.keyHash !== 'string' || !/^[a-f0-9]{64}$/.test(item.keyHash)
      || typeof item.salt !== 'string' || !/^[a-f0-9]{32}$/.test(item.salt))) {
      throw new ProxyError('INVALID_REMOTE_ACCESS_STATE', 500);
    }
    if (item.allowedModels !== null && item.allowedModels !== undefined
      && (!Array.isArray(item.allowedModels) || item.allowedModels.some(id => typeof id !== 'string' || !PUBLIC_ID_RE.test(id)))) {
      throw new ProxyError('INVALID_REMOTE_ACCESS_STATE', 500);
    }
    keys.push({
      id: item.id,
      name: item.name,
      keyPreview: typeof item.keyPreview === 'string' ? item.keyPreview : 'rk_****',
      salt: isRevoked ? null : item.salt,
      keyHash: isRevoked ? null : item.keyHash,
      status: isRevoked ? 'revoked' : 'active',
      allowedModels: item.allowedModels ?? null,
      expiresAt: item.expiresAt ?? null,
      rateLimitPerMinute: item.rateLimitPerMinute ?? null,
      maxConcurrent: item.maxConcurrent ?? null,
      dailyLimit: item.dailyLimit ?? null,
      monthlyLimit: item.monthlyLimit ?? null,
      createdAt: item.createdAt || new Date(0).toISOString(),
      rotatedAt: item.rotatedAt ?? null,
      revokedAt: isRevoked ? (item.revokedAt || new Date(0).toISOString()) : null,
      lastUsedAt: item.lastUsedAt ?? null,
    });
  }
  const quotas = {};
  if (raw.quotas && typeof raw.quotas === 'object' && !Array.isArray(raw.quotas)) {
    for (const [keyId, entry] of Object.entries(raw.quotas)) {
      if (!KEY_ID_RE.test(keyId) || !entry || typeof entry !== 'object') continue;
      quotas[keyId] = {
        day: typeof entry.day === 'string' ? entry.day : '',
        dayCount: Number.isInteger(entry.dayCount) && entry.dayCount >= 0 ? entry.dayCount : 0,
        month: typeof entry.month === 'string' ? entry.month : '',
        monthCount: Number.isInteger(entry.monthCount) && entry.monthCount >= 0 ? entry.monthCount : 0,
      };
    }
  }
  return {
    version: 1,
    config,
    nextKeyNumber: raw.nextKeyNumber,
    keys,
    revokedKeyIds: [...revokedSet],
    quotas,
  };
}

function utcDay(now) {
  return new Date(now).toISOString().slice(0, 10);
}

function utcMonth(now) {
  return new Date(now).toISOString().slice(0, 7);
}

function sanitizeKey(entry, quotas, now = Date.now()) {
  const q = quotas[entry.id];
  const today = utcDay(now);
  const thisMonth = utcMonth(now);
  const expired = entry.status === 'active' && entry.expiresAt && Date.parse(entry.expiresAt) <= now;
  return {
    id: entry.id,
    name: entry.name,
    keyPreview: entry.keyPreview,
    status: expired ? 'expired' : entry.status,
    allowedModels: entry.allowedModels ? [...entry.allowedModels] : null,
    expiresAt: entry.expiresAt,
    rateLimitPerMinute: entry.rateLimitPerMinute,
    maxConcurrent: entry.maxConcurrent,
    dailyLimit: entry.dailyLimit,
    monthlyLimit: entry.monthlyLimit,
    createdAt: entry.createdAt,
    rotatedAt: entry.rotatedAt,
    revokedAt: entry.revokedAt,
    lastUsedAt: entry.lastUsedAt,
    quotaUsage: {
      day: today,
      dayCount: q && q.day === today ? q.dayCount : 0,
      month: thisMonth,
      monthCount: q && q.month === thisMonth ? q.monthCount : 0,
    },
  };
}

function parseKeyOptions(input, publishedModels) {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 80) {
    throw new ProxyError('INVALID_REMOTE_KEY_NAME', 400, 'Key name must be 1 to 80 characters.');
  }
  let allowedModels = null;
  if (input.allowedModels !== undefined && input.allowedModels !== null) {
    if (!Array.isArray(input.allowedModels) || input.allowedModels.length === 0) {
      throw new ProxyError('INVALID_REMOTE_KEY_MODELS', 400);
    }
    const known = new Set(publishedModels.map(item => item.publicId));
    const unique = [];
    for (const id of input.allowedModels) {
      if (typeof id !== 'string' || !PUBLIC_ID_RE.test(id)) {
        throw new ProxyError('INVALID_REMOTE_KEY_MODELS', 400);
      }
      if (known.size > 0 && !known.has(id)) {
        throw new ProxyError('REMOTE_MODEL_NOT_PUBLISHED', 400, `Model ${id} is not published.`);
      }
      if (!unique.includes(id)) unique.push(id);
    }
    allowedModels = unique;
  }
  let expiresAt = null;
  if (input.expiresAt !== undefined && input.expiresAt !== null && input.expiresAt !== '') {
    const ts = Date.parse(String(input.expiresAt));
    if (!Number.isFinite(ts) || ts <= Date.now()) {
      throw new ProxyError('INVALID_REMOTE_KEY_EXPIRY', 400, 'expiresAt must be a valid future ISO timestamp.');
    }
    expiresAt = new Date(ts).toISOString();
  }
  return {
    name,
    allowedModels,
    expiresAt,
    rateLimitPerMinute: positiveIntOrNull(input.rateLimitPerMinute, 'INVALID_REMOTE_KEY_LIMIT'),
    maxConcurrent: positiveIntOrNull(input.maxConcurrent, 'INVALID_REMOTE_KEY_LIMIT'),
    dailyLimit: positiveIntOrNull(input.dailyLimit, 'INVALID_REMOTE_KEY_LIMIT'),
    monthlyLimit: positiveIntOrNull(input.monthlyLimit, 'INVALID_REMOTE_KEY_LIMIT'),
  };
}

export function createRemoteAccessStore({ directory, now = () => Date.now() } = {}) {
  const file = directory ? join(directory, STATE_FILE) : null;
  let state = defaultState();
  let loaded = false;
  let stateError = null;
  let queue = Promise.resolve();

  function serial(task) {
    const run = queue.then(task);
    queue = run.catch(() => {});
    return run;
  }

  async function persist(next) {
    if (file) {
      await writePrivate(file, JSON.stringify(next, null, 2));
    }
    state = next;
    stateError = null;
  }

  async function load() {
    if (loaded) return;
    loaded = true;
    if (!file) return;
    let raw;
    try {
      raw = await readFile(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return;
      stateError = 'REMOTE_ACCESS_STATE_UNREADABLE';
      return;
    }
    try {
      state = validateStoredState(JSON.parse(raw));
      stateError = null;
    } catch (error) {
      state = defaultState();
      stateError = error instanceof ProxyError ? error.code : 'INVALID_REMOTE_ACCESS_STATE';
    }
  }

  function assertHealthy() {
    if (stateError) throw new ProxyError(stateError, 500);
  }

  function generateRawKey() {
    return `${KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
  }

  return {
    async init() {
      await load();
      return { ok: !stateError, error: stateError };
    },
    error() {
      return stateError;
    },
    config() {
      return {
        ...state.config,
        publishedModels: state.config.publishedModels.map(item => ({ ...item })),
      };
    },
    listKeys() {
      const ts = now();
      return state.keys.map(entry => sanitizeKey(entry, state.quotas, ts));
    },
    async updateConfig(patch) {
      await load();
      return serial(async () => {
        assertHealthy();
        const nextConfig = validateConfig(patch || {}, state.config);
        const next = { ...state, config: nextConfig };
        await persist(next);
        return this.config();
      });
    },
    async createKey(input) {
      await load();
      return serial(async () => {
        assertHealthy();
        const options = parseKeyOptions(input || {}, state.config.publishedModels);
        const rawKey = generateRawKey();
        const salt = randomBytes(16).toString('hex');
        const id = `rkey-${state.nextKeyNumber}`;
        const createdAt = new Date(now()).toISOString();
        const entry = {
          id,
          name: options.name,
          keyPreview: keyPreview(rawKey),
          salt,
          keyHash: hashKey(salt, rawKey),
          status: 'active',
          allowedModels: options.allowedModels,
          expiresAt: options.expiresAt,
          rateLimitPerMinute: options.rateLimitPerMinute,
          maxConcurrent: options.maxConcurrent,
          dailyLimit: options.dailyLimit,
          monthlyLimit: options.monthlyLimit,
          createdAt,
          rotatedAt: null,
          revokedAt: null,
          lastUsedAt: null,
        };
        const next = {
          ...state,
          nextKeyNumber: state.nextKeyNumber + 1,
          keys: [...state.keys, entry],
        };
        await persist(next);
        return {
          key: sanitizeKey(entry, state.quotas, now()),
          apiKey: rawKey,
        };
      });
    },
    async rotateKey(keyId) {
      await load();
      return serial(async () => {
        assertHealthy();
        if (typeof keyId !== 'string' || !KEY_ID_RE.test(keyId)) {
          throw new ProxyError('REMOTE_KEY_NOT_FOUND', 404);
        }
        const index = state.keys.findIndex(item => item.id === keyId);
        if (index < 0) throw new ProxyError('REMOTE_KEY_NOT_FOUND', 404);
        const current = state.keys[index];
        if (current.status === 'revoked' || state.revokedKeyIds.includes(keyId)) {
          throw new ProxyError('REMOTE_KEY_REVOKED', 409);
        }
        const rawKey = generateRawKey();
        const salt = randomBytes(16).toString('hex');
        const updated = {
          ...current,
          keyPreview: keyPreview(rawKey),
          salt,
          keyHash: hashKey(salt, rawKey),
          rotatedAt: new Date(now()).toISOString(),
        };
        const keys = [...state.keys];
        keys[index] = updated;
        // Preserve state.quotas[keyId] so rotating a key never resets periodic quotas.
        await persist({ ...state, keys });
        return {
          key: sanitizeKey(updated, state.quotas, now()),
          apiKey: rawKey,
        };
      });
    },
    async revokeKey(keyId) {
      await load();
      return serial(async () => {
        assertHealthy();
        if (typeof keyId !== 'string' || !KEY_ID_RE.test(keyId)) {
          throw new ProxyError('REMOTE_KEY_NOT_FOUND', 404);
        }
        const index = state.keys.findIndex(item => item.id === keyId);
        if (index < 0) throw new ProxyError('REMOTE_KEY_NOT_FOUND', 404);
        const current = state.keys[index];
        const revokedAt = current.revokedAt || new Date(now()).toISOString();
        const updated = {
          ...current,
          status: 'revoked',
          salt: null,
          keyHash: null,
          revokedAt,
        };
        const keys = [...state.keys];
        keys[index] = updated;
        const revokedKeyIds = state.revokedKeyIds.includes(keyId)
          ? state.revokedKeyIds
          : [...state.revokedKeyIds, keyId];
        await persist({ ...state, keys, revokedKeyIds });
        return sanitizeKey(updated, state.quotas, now());
      });
    },
    authenticate(rawToken) {
      if (stateError) throw new ProxyError(stateError, 503);
      if (typeof rawToken !== 'string' || !rawToken.startsWith(KEY_PREFIX) || rawToken.length < 20) {
        throw new ProxyError('INVALID_REMOTE_KEY', 401);
      }
      const revoked = new Set(state.revokedKeyIds);
      for (const entry of state.keys) {
        if (entry.status !== 'active' || !entry.keyHash || !entry.salt || revoked.has(entry.id)) {
          continue;
        }
        const candidate = Buffer.from(hashKey(entry.salt, rawToken), 'hex');
        const expected = Buffer.from(entry.keyHash, 'hex');
        if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) {
          const ts = now();
          if (entry.expiresAt && Date.parse(entry.expiresAt) <= ts) {
            throw new ProxyError('REMOTE_KEY_EXPIRED', 401);
          }
          return {
            id: entry.id,
            name: entry.name,
            allowedModels: entry.allowedModels ? [...entry.allowedModels] : null,
            rateLimitPerMinute: entry.rateLimitPerMinute,
            maxConcurrent: entry.maxConcurrent,
            dailyLimit: entry.dailyLimit,
            monthlyLimit: entry.monthlyLimit,
          };
        }
      }
      throw new ProxyError('INVALID_REMOTE_KEY', 401);
    },
    authorizedModels(key) {
      const published = state.config.publishedModels;
      if (!key.allowedModels) return published.map(item => ({ ...item }));
      const allowed = new Set(key.allowedModels);
      return published.filter(item => allowed.has(item.publicId)).map(item => ({ ...item }));
    },
    async consumeQuota(keyId) {
      await load();
      return serial(async () => {
        assertHealthy();
        const entry = state.keys.find(item => item.id === keyId);
        if (!entry || entry.status !== 'active' || state.revokedKeyIds.includes(keyId)) {
          throw new ProxyError('REMOTE_KEY_REVOKED', 401);
        }
        const ts = now();
        if (entry.expiresAt && Date.parse(entry.expiresAt) <= ts) {
          throw new ProxyError('REMOTE_KEY_EXPIRED', 401);
        }
        const today = utcDay(ts);
        const thisMonth = utcMonth(ts);
        const prev = state.quotas[keyId] || { day: today, dayCount: 0, month: thisMonth, monthCount: 0 };
        const dayCount = prev.day === today ? prev.dayCount : 0;
        const monthCount = prev.month === thisMonth ? prev.monthCount : 0;
        if (entry.dailyLimit !== null && dayCount >= entry.dailyLimit) {
          throw new ProxyError('REMOTE_QUOTA_EXCEEDED', 429, 'Daily request quota exceeded.');
        }
        if (entry.monthlyLimit !== null && monthCount >= entry.monthlyLimit) {
          throw new ProxyError('REMOTE_QUOTA_EXCEEDED', 429, 'Monthly request quota exceeded.');
        }
        const quotas = {
          ...state.quotas,
          [keyId]: {
            day: today,
            dayCount: dayCount + 1,
            month: thisMonth,
            monthCount: monthCount + 1,
          },
        };
        const keys = state.keys.map(item => item.id === keyId
          ? { ...item, lastUsedAt: new Date(ts).toISOString() }
          : item);
        await persist({ ...state, keys, quotas });
      });
    },
  };
}
