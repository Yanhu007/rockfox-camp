import {
  ProxyError,
  readModelCatalogCache,
  writeModelCatalogCache,
} from './state.mjs';

export function catalogKey(providerId, accountName) {
  return `${providerId}:${String(accountName || 'default').toLowerCase()}`;
}

export function catalogDigest(models) {
  return JSON.stringify(
    (Array.isArray(models) ? models : []).map(model => [
      model.id,
      model.display_name || model.name || model.id,
      model.supported_endpoints || [],
      model.capabilities?.limits?.max_context_window_tokens ?? null,
      model.capabilities?.supports?.reasoning_effort || [],
    ]),
  );
}

export function normalizeCatalogEntry(entry) {
  if (!entry || typeof entry !== 'object' || !Array.isArray(entry.models)) return null;
  const error = typeof entry.error === 'string' && entry.error ? entry.error : null;
  const checkedAt = typeof entry.checkedAt === 'string' ? entry.checkedAt : null;
  const lastSuccessAt = typeof entry.lastSuccessAt === 'string'
    ? entry.lastSuccessAt
    : (!error && entry.models.length ? checkedAt : null);
  const lastAttemptAt = typeof entry.lastAttemptAt === 'string'
    ? entry.lastAttemptAt
    : (checkedAt || lastSuccessAt);
  const stale = Boolean(entry.stale || (error && entry.models.length > 0));
  return {
    provider: entry.provider,
    account: entry.account || null,
    models: entry.models,
    checkedAt: lastSuccessAt || checkedAt,
    lastSuccessAt,
    lastAttemptAt,
    error,
    status: entry.status ?? (error ? 502 : 200),
    ...(entry.detail ? { detail: entry.detail } : {}),
    stale,
  };
}

export function waitWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function throwCachedCatalogError(entry) {
  throw new ProxyError(entry.error, entry.status || 403, entry.detail);
}

export function createCatalogService({
  directory,
  enabled = true,
  ttlMs = 15 * 60_000,
  refreshMs = 10 * 60_000,
  lifetimeSignal,
  onCatalogChange = null,
}) {
  const entries = new Map();
  const previewEntries = new Map();
  const inFlight = new Map();
  const attemptSeq = new Map();
  let version = 0;
  let loaded = false;
  let loadPromise = null;
  let writeChain = Promise.resolve();
  let timer = null;
  let listener = onCatalogChange;

  const notifyChange = changedKeys => {
    if (!listener || !changedKeys.size) return;
    void Promise.resolve(listener({ changedKeys: new Set(changedKeys) })).catch(() => {});
  };

  const ensureLoaded = async () => {
    if (!enabled || loaded) return;
    if (!loadPromise) {
      loadPromise = readModelCatalogCache(directory).then(saved => {
        for (const [key, rawEntry] of Object.entries(saved.entries || {})) {
          const entry = normalizeCatalogEntry(rawEntry);
          if (entry && (entry.checkedAt || entry.lastAttemptAt) && !entries.has(key)) {
            entries.set(key, entry);
            version++;
          }
        }
        loaded = true;
      }).catch(() => { loaded = true; }).finally(() => { loadPromise = null; });
    }
    await loadPromise;
  };

  const persist = () => {
    if (!enabled || !directory) return Promise.resolve();
    const payload = Object.fromEntries(entries.entries());
    const op = writeChain.then(() =>
      writeModelCatalogCache(directory, { version: 1, entries: payload }));
    writeChain = op.catch(() => {});
    return op.catch(() => {});
  };

  const isFresh = entry => {
    const ts = entry?.lastSuccessAt || entry?.checkedAt;
    return Boolean(entry && Number.isFinite(Date.parse(ts)) && (Date.now() - Date.parse(ts)) < ttlMs);
  };

  const isErrorFresh = entry => {
    const ts = entry?.lastAttemptAt || entry?.checkedAt;
    return Boolean(entry && Number.isFinite(Date.parse(ts)) && (Date.now() - Date.parse(ts)) < ttlMs);
  };

  return {
    get enabled() {
      return enabled;
    },
    ensureLoaded,
    version() {
      return version;
    },
    getEntry(providerId, accountName) {
      return entries.get(catalogKey(providerId, accountName)) || null;
    },
    async deleteEntry(providerId, accountName) {
      await ensureLoaded();
      const key = catalogKey(providerId, accountName);
      attemptSeq.set(key, (attemptSeq.get(key) || 0) + 1);
      inFlight.delete(key);
      if (!entries.delete(key)) return false;
      version++;
      await persist();
      notifyChange(new Set([key]));
      return true;
    },
    setChangeListener(fn) {
      listener = typeof fn === 'function' ? fn : null;
    },
    snapshot() {
      const result = {};
      for (const [key, entry] of entries.entries()) {
        result[key] = {
          provider: entry.provider,
          account: entry.account,
          checkedAt: entry.lastSuccessAt || entry.checkedAt || null,
          lastSuccessAt: entry.lastSuccessAt || null,
          lastAttemptAt: entry.lastAttemptAt || entry.checkedAt || null,
          modelCount: entry.models.length > 0 || !entry.error ? entry.models.length : null,
          error: entry.error || null,
          status: entry.status ?? null,
          stale: Boolean(entry.stale),
        };
      }
      return result;
    },
    async getOrFetch({ provider, account, force = false, preview = false, signal, metadata = {}, fetcher, replacePending = false }) {
      await ensureLoaded();
      const key = catalogKey(provider, account);
      if (!force) {
        const cached = (preview && previewEntries.get(key)) || entries.get(key);
        if (cached) {
          if (cached.error && !cached.models.length && isErrorFresh(cached)) {
            throwCachedCatalogError(cached);
          }
          if (!cached.error && isFresh(cached)) {
            metadata.catalogSource = 'cache';
            metadata.catalogStale = false;
            metadata.lastSuccessAt = cached.lastSuccessAt || cached.checkedAt || null;
            metadata.lastAttemptAt = cached.lastAttemptAt || cached.checkedAt || null;
            return cached.models;
          }
          if (cached.stale && cached.models.length > 0 && isErrorFresh(cached)) {
            metadata.catalogSource = 'stale-cache';
            metadata.catalogStale = true;
            metadata.catalogError = cached.error;
            metadata.catalogErrorStatus = cached.status;
            metadata.lastSuccessAt = cached.lastSuccessAt || cached.checkedAt || null;
            metadata.lastAttemptAt = cached.lastAttemptAt || null;
            return cached.models;
          }
        }
      }
      if (!replacePending && inFlight.has(key)) {
        const shared = await waitWithSignal(inFlight.get(key), signal);
        metadata.catalogSource = shared.source;
        metadata.catalogStale = shared.stale;
        metadata.catalogChanged = shared.changed;
        metadata.lastSuccessAt = shared.lastSuccessAt;
        metadata.lastAttemptAt = shared.lastAttemptAt;
        return shared.models;
      }
      const seq = (attemptSeq.get(key) || 0) + 1;
      attemptSeq.set(key, seq);
      const sharedSignal = lifetimeSignal
        ? AbortSignal.any([lifetimeSignal, AbortSignal.timeout(120_000)])
        : AbortSignal.timeout(120_000);
      const run = (async () => {
        try {
          const models = await fetcher(sharedSignal);
          const nowIso = new Date().toISOString();
          const previous = entries.get(key);
          const recovered = Boolean(previous?.error || previous?.stale);
          const changed = !previous || recovered
            || catalogDigest(previous.models) !== catalogDigest(models);
          if ((attemptSeq.get(key) || 0) === seq) {
            const target = preview ? previewEntries : entries;
            target.set(key, {
              provider,
              account: account || null,
              models,
              checkedAt: nowIso,
              lastSuccessAt: nowIso,
              lastAttemptAt: nowIso,
              error: null,
              status: 200,
              stale: false,
            });
            if (!preview) {
              version++;
              await persist();
              if (changed) notifyChange(new Set([key]));
            }
          }
          return {
            models,
            source: 'live',
            stale: false,
            changed,
            lastSuccessAt: nowIso,
            lastAttemptAt: nowIso,
          };
        } catch (error) {
          const nowIso = new Date().toISOString();
          const code = error instanceof ProxyError ? error.code : 'CATALOG_FETCH_FAILED';
          const status = error instanceof ProxyError ? error.status : 502;
          const detail = error instanceof ProxyError ? error.detail : undefined;
          if (!preview && (attemptSeq.get(key) || 0) === seq && !lifetimeSignal?.aborted) {
            const previous = entries.get(key);
            if ([401, 403].includes(status)) {
              entries.set(key, {
                provider,
                account: account || null,
                models: [],
                checkedAt: nowIso,
                lastSuccessAt: previous?.lastSuccessAt || null,
                lastAttemptAt: nowIso,
                error: code,
                status,
                ...(detail ? { detail } : {}),
                stale: false,
              });
            } else if (previous?.models?.length) {
              const preservedSuccess = previous.lastSuccessAt || previous.checkedAt || null;
              entries.set(key, {
                provider,
                account: account || null,
                models: previous.models,
                checkedAt: preservedSuccess,
                lastSuccessAt: preservedSuccess,
                lastAttemptAt: nowIso,
                error: code,
                status,
                ...(detail ? { detail } : {}),
                stale: true,
              });
            } else {
              entries.set(key, {
                provider,
                account: account || null,
                models: [],
                checkedAt: nowIso,
                lastSuccessAt: null,
                lastAttemptAt: nowIso,
                error: code,
                status,
                ...(detail ? { detail } : {}),
                stale: false,
              });
            }
            version++;
            await persist();
          }
          throw error;
        }
      })().finally(() => {
        if (inFlight.get(key) === run) inFlight.delete(key);
      });
      inFlight.set(key, run);
      const result = await waitWithSignal(run, signal);
      metadata.catalogSource = result.source;
      metadata.catalogStale = result.stale;
      metadata.catalogChanged = result.changed;
      metadata.lastSuccessAt = result.lastSuccessAt;
      metadata.lastAttemptAt = result.lastAttemptAt;
      return result.models;
    },
    startRefreshLoop(refreshFn) {
      // Compare the first active refresh with the original persisted state, not the preview.
      previewEntries.clear();
      if (!enabled || timer) return;
      void ensureLoaded().then(() => {
        if (!lifetimeSignal?.aborted) return refreshFn(lifetimeSignal);
      }).catch(() => {});
      timer = setInterval(() => {
        if (!lifetimeSignal?.aborted) void refreshFn(lifetimeSignal).catch(() => {});
      }, refreshMs);
      timer.unref?.();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
