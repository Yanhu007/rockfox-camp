import { ProxyError } from '../../state.mjs';

export function createRemoteLimiter({ now = () => Date.now() } = {}) {
  let active = 0;
  const activeByKey = new Map();
  const rateWindows = new Map();
  const inflightByKey = new Map();
  const allInflight = new Set();

  function effectiveGlobalCap(maximumConcurrent, configuredCap) {
    // Always reserve capacity for local clients when gateway concurrency > 1.
    const reserveSafe = maximumConcurrent > 1
      ? Math.max(1, maximumConcurrent - 1)
      : 1;
    const defaultCap = maximumConcurrent > 1
      ? Math.max(1, Math.floor(maximumConcurrent / 2))
      : 1;
    if (Number.isInteger(configuredCap) && configuredCap >= 1) {
      return Math.min(configuredCap, reserveSafe);
    }
    return Math.min(defaultCap, reserveSafe);
  }

  function admit({ key, maximumConcurrent, remoteMaxConcurrent, controller }) {
    const cap = effectiveGlobalCap(maximumConcurrent, remoteMaxConcurrent);
    if (active >= cap) {
      throw new ProxyError('REMOTE_GATEWAY_BUSY', 429);
    }
    const keyActive = activeByKey.get(key.id) || 0;
    if (key.maxConcurrent !== null && keyActive >= key.maxConcurrent) {
      throw new ProxyError('REMOTE_CONCURRENCY_LIMITED', 429);
    }
    if (key.rateLimitPerMinute !== null) {
      const ts = now();
      const cutoff = ts - 60_000;
      const history = (rateWindows.get(key.id) || []).filter(time => time > cutoff);
      if (history.length >= key.rateLimitPerMinute) {
        rateWindows.set(key.id, history);
        throw new ProxyError('REMOTE_RATE_LIMITED', 429);
      }
      history.push(ts);
      rateWindows.set(key.id, history);
    }
    active++;
    activeByKey.set(key.id, keyActive + 1);
    allInflight.add(controller);
    let set = inflightByKey.get(key.id);
    if (!set) {
      set = new Set();
      inflightByKey.set(key.id, set);
    }
    set.add(controller);

    let released = false;
    return function release() {
      if (released) return;
      released = true;
      active = Math.max(0, active - 1);
      const next = (activeByKey.get(key.id) || 1) - 1;
      if (next <= 0) activeByKey.delete(key.id);
      else activeByKey.set(key.id, next);
      allInflight.delete(controller);
      const keySet = inflightByKey.get(key.id);
      if (keySet) {
        keySet.delete(controller);
        if (keySet.size === 0) inflightByKey.delete(key.id);
      }
    };
  }

  function abortKey(keyId, code = 'REMOTE_KEY_REVOKED', status = 401) {
    const set = inflightByKey.get(keyId);
    if (!set) return 0;
    const reason = new ProxyError(code, status);
    let count = 0;
    for (const controller of [...set]) {
      controller.abort(reason);
      count++;
    }
    return count;
  }

  function abortAll(code = 'REMOTE_ACCESS_DISABLED', status = 503) {
    const reason = new ProxyError(code, status);
    let count = 0;
    for (const controller of [...allInflight]) {
      controller.abort(reason);
      count++;
    }
    return count;
  }

  function snapshot(maximumConcurrent, configuredCap) {
    return {
      active,
      maxConcurrent: effectiveGlobalCap(maximumConcurrent, configuredCap),
      byKey: Object.fromEntries(activeByKey),
    };
  }

  return {
    admit,
    abortKey,
    abortAll,
    snapshot,
  };
}
