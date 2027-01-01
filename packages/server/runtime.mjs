import { homedir } from 'node:os';
import { createAudit, initialize, ProxyError, stateDirectory } from '../../state.mjs';
import { provisionVSCodeKey } from '../../clientIdentity.mjs';
import { createProviders } from '../../providers.mjs';
import { startGateway } from '../../server.mjs';
import { fetchCompleteCatalog, syncClientModelCatalogs } from '../../clients.mjs';
import { notifyClientRestartRequired } from '../../clientApps.mjs';
import { createCatalogSyncCoordinator } from '../../clientSync.mjs';
import { acquireControl } from './control.mjs';
import { systemActions } from './system.mjs';
import { openTelemetry, telemetryRelease } from './telemetry.mjs';
import { SERVICE_NAME } from '../bootstrap/startup.mjs';
import manifest from '../../package.json' with { type: 'json' };

function catalogSync({ gateway, key, home, platform, env, audit, notify, providers }) {
  const getCatalog = (provider, account) => fetchCompleteCatalog({
    url: gateway.url, key, provider, account: account || null, source: 'admin', timeoutMs: 30_000,
  });
  const isProviderSupported = provider => providers?.isSupported?.(provider) !== false;
  return createCatalogSyncCoordinator({
    runSync: changedKeys => syncClientModelCatalogs({
      url: gateway.url, home, platform, env, changedKeys, getCatalog, isProviderSupported, beforeCodexSync: gateway.beforeCodexSync,
      withSyncLock: gateway.withSyncLock,
    }),
    onUpdated: async result => {
      await audit({
        action: 'client-sync', outcome: 'success', phase: 'complete', status: 200, requestSource: 'admin',
        clients: result.updatedClients, restartRequired: result.restartRequired,
      });
      const targets = result.results.filter(item => item.updated && item.restartRequired).map(item => item.client);
      if (targets.length) {
        void notify(targets, { platform }).catch(() => process.stderr.write('CLIENT_NOTIFICATION_FAILED\n'));
      }
    },
    onSkipped: async skipped => {
      for (const item of skipped) {
        for (const detail of item.skippedTargets || [item]) {
          await audit({ action: 'client-sync', outcome: 'skipped', phase: 'catalog',
            code: detail.reason, status: 200, requestSource: 'admin', clients: [item.client], target: detail.target });
        }
      }
    },
    onFailed: async failures => {
      for (const item of failures) {
        await audit({ action: 'client-sync', outcome: 'failure', phase: 'sync',
          code: item.reason, status: 500, requestSource: 'admin', clients: [item.client] });
      }
    },
  });
}

export async function serveCamp({ directory = stateDirectory(), port, runtimeSlot, validate }) {
  const server = await startCampServer({
    directory, port, validate, system: systemActions({ directory, port, runtimeSlot }),
    telemetryFetch: telemetryRelease(manifest, process.env) ? fetch : undefined,
  });
  console.log(`${SERVICE_NAME} listening on ${server.url}`);
  console.log(`Admin console: ${server.url}/admin`);
  const stop = () => server.close().catch(() => {
    process.stderr.write('SHUTDOWN_FAILED\n');
    process.exitCode = 1;
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, stop);
}

function acceptableCandidateCatalog(catalog) {
  if (!catalog?.ok || catalog.stale || catalog.hasMore || !catalog.models?.length) return false;
  if (catalog.complete) return true;
  return catalog.reason === 'partial_catalog'
    && Array.isArray(catalog.errors) && catalog.errors.length > 0
    && catalog.errors.every(error => error?.code === 'COPILOT_FEATURE_NOT_AUTHORIZED');
}

function acceptableCandidateSkip(row, catalogs) {
  const targets = Array.isArray(row.skippedTargets) && row.skippedTargets.length
    ? row.skippedTargets
    : [{ target: row.target, reason: row.reason }];
  return targets.every(({ target, reason }) => {
    const catalog = catalogs.get(target);
    if (reason === 'partial_catalog') return acceptableCandidateCatalog(catalog);
    return reason === 'catalog_http_error' && catalog?.status === 401
      && ['M365_LOGIN_REQUIRED', 'GITHUB_LOGIN_REQUIRED', 'ZHIPU_LOGIN_REQUIRED', 'AGNES_LOGIN_REQUIRED']
        .includes(catalog?.code);
  });
}

async function validateCandidate({ gateway, key, home, platform, env, providers }) {
  const { url, fetchProbe } = gateway;
  const signal = AbortSignal.timeout(60_000);
  const health = await fetchProbe(`${url}/health`, { signal,
    headers: { 'x-api-key': key, 'X-Rockfox-Source': 'admin' } });
  if (!health.ok || (await health.json()).status !== 'ok') throw new ProxyError('RUNTIME_HEALTH_FAILED', 503);
  const portal = await fetchProbe(`${url}/admin`, { signal });
  if (!portal.ok || !(await portal.text()).includes('/admin/app.js')) throw new ProxyError('RUNTIME_PORTAL_FAILED', 503);
  await gateway.validateClients();
  await providers.beginValidation?.();
  const { data } = await gateway.invoke('accounts.list');
  const catalogs = new Map();
  const getCatalog = async (provider, account) => {
    const result = await fetchCompleteCatalog({ url, key, provider, account, signal, fetchImpl: fetchProbe });
    catalogs.set(account ? `${provider}/${account}` : provider, result);
    return result;
  };
  const known = Object.values(providers.catalogSnapshot?.() ?? {})
    .some(item => item.account && providers.isSupported?.(item.provider) !== false);
  if (known || data.some(item => item.supported !== false && item.accounts.length)) {
    const catalog = await getCatalog('unified');
    if (!acceptableCandidateCatalog(catalog)) throw new ProxyError('RUNTIME_CATALOG_FAILED', 409);
  }
  const isProviderSupported = provider => providers.isSupported?.(provider) !== false;
  const preview = await syncClientModelCatalogs({ url, home, platform, env, getCatalog, isProviderSupported, dryRun: true });
  if (preview.results.some(row => row.failed
    || (row.skipped && !acceptableCandidateSkip(row, catalogs))
    || ['invalid_json', 'invalid_catalog_path', 'provider_missing'].includes(row.reason))) {
    throw new ProxyError('RUNTIME_SYNC_CHECK_FAILED', 409);
  }
  signal.throwIfAborted();
}

export async function startCampServer({
  home = homedir(), platform = process.platform, env = process.env,
  directory = stateDirectory(platform, env, home), port = 18189,
  providers: suppliedProviders, audit: suppliedAudit, notify = notifyClientRestartRequired,
  accountUsage, antigravityLauncher, clientHubOptions, system, telemetryFetch, validate = false, development = false,
} = {}) {
  const control = await acquireControl(directory);
  let providers;
  let gateway;
  let telemetry;
  let coordinator;
  let shutdown;
  let activationDeadline;
  let pendingActivation = validate;
  async function stop() {
    clearTimeout(activationDeadline);
    try {
      await telemetry?.close();
      providers?.setCatalogChangeListener(null);
      // A sync already in progress still needs the local catalog endpoint.
      await coordinator?.whenIdle();
    } finally {
      try {
        try { await gateway?.close(); } finally { await providers?.close(); }
      } finally { await control.close(); }
    }
  }
  const close = () => shutdown ??= stop();
  try {
    if (telemetryFetch && !development) {
      telemetry = await openTelemetry({ directory, platform, fetchImpl: telemetryFetch });
    }
    const state = await initialize(directory);
    const audit = suppliedAudit ?? await createAudit(directory);
    await provisionVSCodeKey(state);
    providers = suppliedProviders ?? createProviders(directory);
    gateway = await startGateway({
      ...state, port, providers, audit, home, platform, env, accountUsage, antigravityLauncher, clientHubOptions, system,
      validating: validate, development, telemetry,
    });
    if (validate) await validateCandidate({ gateway, key: state.key, home, platform, env, providers });
    coordinator = catalogSync({ gateway, key: state.key, home, platform, env, audit, notify, providers });
    const startRefresh = () => {
      if (!development) providers.setCatalogChangeListener(({ changedKeys }) => coordinator.enqueue(changedKeys));
      providers.startCatalogRefresh();
      telemetry?.start();
    };
    if (!validate) startRefresh();
    await control.publish({
      ...gateway,
      activity: () => ({ ...gateway.activity(), syncing: coordinator.isBusy(), pendingActivation }),
      invoke(id, input) {
        if (pendingActivation) throw new ProxyError('SERVER_NOT_READY', 503);
        return gateway.invoke(id, input);
      },
      activate() {
        if (!pendingActivation || shutdown) throw new ProxyError('RUNTIME_NOT_PENDING', 409);
        gateway.finishValidation(startRefresh);
        pendingActivation = false;
        clearTimeout(activationDeadline);
      },
      beginStop() {
        if (coordinator.isBusy()) throw new ProxyError('SERVER_BUSY', 409);
        gateway.beginStop();
        return close;
      },
    });
    if (pendingActivation) {
      activationDeadline = setTimeout(() => {
        close().catch(() => { process.stderr.write('SHUTDOWN_FAILED\n'); process.exitCode = 1; });
      }, 60_000);
    }
    return { url: gateway.url, close };
  } catch (error) {
    await close();
    throw error;
  }
}
