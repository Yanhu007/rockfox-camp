import { homedir } from 'node:os';
import { createAudit, initialize, ProxyError, stateDirectory } from '../../state.mjs';
import { provisionVSCodeKey } from '../../clientIdentity.mjs';
import { createProviders } from '../../providers.mjs';
import { startGateway } from '../../server.mjs';
import { fetchCompleteCatalog, syncClientModelCatalogs } from '../../clients.mjs';
import { notifyClientRestartRequired } from '../../clientApps.mjs';
import { createCatalogSyncCoordinator } from '../../clientSync.mjs';
import { acquireControl } from './control.mjs';

function catalogSync({ gateway, key, home, platform, env, audit, notify }) {
  const getCatalog = (provider, account) => fetchCompleteCatalog({
    url: gateway.url, key, provider, account: account || null, source: 'admin', timeoutMs: 30_000,
  });
  return createCatalogSyncCoordinator({
    runSync: changedKeys => syncClientModelCatalogs({
      url: gateway.url, home, platform, env, changedKeys, getCatalog, beforeCodexSync: gateway.beforeCodexSync,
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

export async function serveCamp(options) {
  const server = await startCampServer(options);
  console.log(`Copilot gateway listening on ${server.url}`);
  console.log(`Admin console: ${server.url}/admin`);
  const stop = () => server.close().catch(() => {
    process.stderr.write('SHUTDOWN_FAILED\n');
    process.exitCode = 1;
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, stop);
}

export async function startCampServer({
  home = homedir(), platform = process.platform, env = process.env,
  directory = stateDirectory(platform, env, home), port = 18189,
  providers: suppliedProviders, audit: suppliedAudit, notify = notifyClientRestartRequired,
  accountUsage, antigravityLauncher, clientHubOptions,
} = {}) {
  const control = await acquireControl(directory);
  let providers;
  let gateway;
  let coordinator;
  let shutdown;
  async function stop() {
    try {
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
    const state = await initialize(directory);
    const audit = suppliedAudit ?? await createAudit(directory);
    await provisionVSCodeKey(state);
    providers = suppliedProviders ?? createProviders(directory);
    gateway = await startGateway({
      ...state, port, providers, audit, home, platform, env, accountUsage, antigravityLauncher, clientHubOptions,
    });
    coordinator = catalogSync({ gateway, key: state.key, home, platform, env, audit, notify });
    providers.setCatalogChangeListener(({ changedKeys }) => coordinator.enqueue(changedKeys));
    providers.startCatalogRefresh();
    await control.publish({
      ...gateway,
      activity: () => ({ ...gateway.activity(), syncing: coordinator.isBusy() }),
      beginStop() {
        if (coordinator.isBusy()) throw new ProxyError('SERVER_BUSY', 409);
        gateway.beginStop();
        return close;
      },
    });
    return { url: gateway.url, close };
  } catch (error) {
    await close();
    throw error;
  }
}
