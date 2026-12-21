export function catalogPageError(page, version) {
  if (!Array.isArray(page?.data) || typeof page.has_more !== 'boolean'
    || typeof page.partial !== 'boolean' || typeof page.stale !== 'boolean'
    || (page.errors !== undefined && !Array.isArray(page.errors))
    || page.data.some(item => typeof item?.id !== 'string' || !item.id.trim())) return 'invalid_catalog_payload';
  if (typeof page.snapshot_version !== 'string' || !page.snapshot_version.trim()
    || (version !== null && page.snapshot_version !== version)) return 'snapshot_changed';
  if (page.has_more && (!page.data.length || page.last_id !== page.data.at(-1).id)) return 'invalid_cursor';
  return null;
}

export function normalizeCatalogForSync(raw) {
  if (Array.isArray(raw)) {
    return { complete: true, models: raw, reason: null, errors: [] };
  }
  if (!raw || typeof raw !== 'object') {
    return { complete: false, models: [], reason: 'catalog_error', errors: [] };
  }
  const errors = Array.isArray(raw.errors) ? raw.errors : [];
  const list = Array.isArray(raw.models) ? raw.models : Array.isArray(raw.data) ? raw.data : null;
  const hasMore = Boolean(raw.hasMore || raw.has_more);
  const partial = Boolean(raw.partial || errors.length > 0);
  const stale = Boolean(raw.stale);
  const ok = raw.ok !== false;
  const complete = raw.complete !== false;
  if (!ok || !complete || partial || stale || hasMore || !list) {
    const reason = raw.reason
      || (stale ? 'stale_catalog'
        : partial ? 'partial_catalog'
          : hasMore ? 'incomplete_pagination'
            : 'catalog_error');
    return { complete: false, models: [], reason, errors };
  }
  return { complete: true, models: list, reason: null, errors: [] };
}

export function decideCodexSync({ targetLabel, rawCatalog, currentContent, buildCatalog }) {
  const catalog = normalizeCatalogForSync(rawCatalog);
  if (!catalog.complete) {
    return {
      action: 'skip',
      client: 'codex',
      updated: false,
      skipped: true,
      reason: catalog.reason,
      target: targetLabel,
    };
  }
  if (!catalog.models.length) {
    return {
      action: 'skip',
      client: 'codex',
      updated: false,
      skipped: true,
      reason: 'empty_catalog',
      target: targetLabel,
    };
  }
  const built = buildCatalog(catalog.models);
  if (!built.models.length) {
    return {
      action: 'skip',
      client: 'codex',
      updated: false,
      skipped: true,
      reason: 'no_responses_models',
      target: targetLabel,
    };
  }
  const serialized = `${JSON.stringify(built, null, 2)}\n`;
  if (currentContent === serialized) {
    return {
      action: 'noop',
      client: 'codex',
      updated: false,
      reason: 'unchanged',
      target: targetLabel,
      modelCount: built.models.length,
    };
  }
  return {
    action: 'write',
    client: 'codex',
    updated: true,
    restartRequired: true,
    target: targetLabel,
    modelCount: built.models.length,
    serialized,
  };
}

export function decideVSCodeSync({ groups, groupTargets, catalogsByKey, buildEntries }) {
  let groupsUpdated = 0;
  let totalModels = 0;
  const skippedTargets = [];
  const nextGroups = [];

  for (let index = 0; index < groups.length; index++) {
    const group = groups[index];
    const match = groupTargets[index];
    if (!match) {
      nextGroups.push(group);
      continue;
    }
    const { target, url, targetLabel, cacheKey } = match;
    const catalog = normalizeCatalogForSync(catalogsByKey.get(cacheKey));
    if (!catalog.complete) {
      skippedTargets.push({ target: targetLabel, reason: catalog.reason });
      nextGroups.push(group);
      continue;
    }
    if (!catalog.models.length) {
      skippedTargets.push({ target: targetLabel, reason: 'empty_catalog' });
      nextGroups.push(group);
      continue;
    }
    const updatedModels = buildEntries(catalog.models, url, target, group.models);
    if (!updatedModels.length) {
      skippedTargets.push({ target: targetLabel, reason: 'no_compatible_models' });
      nextGroups.push(group);
      continue;
    }
    if (JSON.stringify(group.models) !== JSON.stringify(updatedModels)) {
      groupsUpdated++;
      totalModels += updatedModels.length;
      nextGroups.push({ ...group, models: updatedModels });
    } else {
      nextGroups.push(group);
    }
  }

  if (skippedTargets.length) {
    return {
      action: 'skip',
      client: 'vscode',
      updated: false,
      skipped: true,
      reason: skippedTargets[0].reason,
      skippedTargets,
    };
  }
  if (!groupsUpdated) {
    return { action: 'noop', client: 'vscode', updated: false, reason: 'unchanged' };
  }
  return {
    action: 'write',
    client: 'vscode',
    updated: true,
    restartRequired: false,
    groupsUpdated,
    modelCount: totalModels,
    serialized: `${JSON.stringify(nextGroups, null, 2)}\n`,
  };
}

export function createCatalogSyncCoordinator({ runSync, onUpdated, onSkipped, onFailed }) {
  const pendingChangedKeys = new Set();
  let hadSkippedTargets = false;
  let running = false;
  let idleResolve = null;
  let idlePromise = Promise.resolve();

  const drain = async () => {
    if (running) return;
    running = true;
    idlePromise = new Promise(resolve => { idleResolve = resolve; });
    try {
      while (pendingChangedKeys.size > 0) {
        const batch = new Set(pendingChangedKeys);
        pendingChangedKeys.clear();
        const effectiveKeys = hadSkippedTargets ? null : batch;
        try {
          const result = await runSync(effectiveKeys);
          const skipped = result.results.filter(item => item.skipped);
          const failed = result.results.filter(item => item.failed);
          hadSkippedTargets = skipped.length > 0 || failed.length > 0;
          if (result.updatedClients?.length) await onUpdated?.(result);
          if (skipped.length) await onSkipped?.(skipped, result);
          if (failed.length) await onFailed?.(failed);
        } catch {
          hadSkippedTargets = true;
          if (onFailed) await onFailed([{ client: 'queue', reason: 'CLIENT_SYNC_FAILED' }]);
          else process.stderr.write('CLIENT_SYNC_FAILED\n');
        }
      }
    } finally {
      running = false;
      idleResolve?.();
      idleResolve = null;
    }
  };

  return {
    enqueue(changedKeys) {
      for (const key of changedKeys || []) pendingChangedKeys.add(key);
      void drain().catch(() => process.stderr.write('CLIENT_SYNC_REPORT_FAILED\n'));
    },
    whenIdle() {
      return idlePromise;
    },
    isBusy() {
      return running || pendingChangedKeys.size > 0;
    },
    hasSkippedTargets() {
      return hadSkippedTargets;
    },
  };
}
