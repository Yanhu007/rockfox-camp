import {
  ERROR_LABELS,
  VIEW_META,
  actionLabel,
  codeBlock,
  emptyState,
  errorMessage,
  esc,
  formatAmount,
  formatBytes,
  formatDuration,
  formatHistoryNotice,
  formatPercent,
  formatQuantity,
  formatTime,
  formatTokens,
  formatUptime,
  icon,
  logDetailRow,
  outcomeLabel,
  overviewMetric,
  pageHeader,
  planLabel,
  rangeLabel,
  relativeTime,
  statusBadge,
} from './modules/format.js';
import {
  smokeFormParts,
  renderModelComparisonDrawer,
  renderModelDrawerParts,
  renderModelTableContent,
} from './modules/models.js';
import { GATEWAY_WIRES, supportsClaudeMessages, supportsCodexResponses } from '/admin/shared/capabilities.mjs';
import {
  accountStatus,
  accountSummaryFromProviders,
  apiKeyLoginForm,
  renderHealthAnalysisPanel,
  renderProviderAccountsView,
  zhipuGuide,
  zhipuKeyDrawer,
} from './modules/accounts.js';
import {
  renderUsageHistoryPanel,
  renderUsageModels as renderUsageModelsTable,
  renderUsageTimeline,
} from './modules/usage.js';
import {
  filterLogRows,
  logAccount,
} from './modules/diagnostics.js';
import {
  antigravityGuide,
  clientModelList,
  clientEntries,
  renderClientRows,
  clientStatus,
  renderBackupListBody,
  renderClientPreviewParts,
  renderRestorePreviewParts,
} from './modules/clients.js';
import { createHubUI, installationLabel, pendingConnection } from './modules/clientHub.js';

const store = {
  view: readView(),
  snapshot: null,
  models: {},
  modelCatalogs: {},
  logs: null,
  selectedProvider: 'unified',
  modelSearch: '',
  modelCategories: new Set(['chat', 'embedding', 'image', 'decision']),
  collapsedGroups: new Set(),
  wireFilter: 'all',
  modelLayout: 'table',
  diagnosticSearch: '',
  diagnosticOutcome: 'issues',
  diagnosticProvider: 'all',
  diagnosticAction: 'all',
  logsError: null,
  usageTab: 'gateway',
  trendModel: '',
  usageRange: '24h',
  usageRequest: null,
  usageByRange: {},
  usageLoading: false,
  usageError: null,
  usageHistory: null,
  usageHistoryLoading: false,
  usageHistoryError: null,
  quota: null,
  quotaError: null,
  billingContext: null,
  billingRequest: null,
  billingScopes: null,
  billing: null,
  billingError: null,
  billingLoading: false,
  billingScope: 'user',
  billingAccount: null,
  billingYear: new Date().getFullYear(),
  billingMonth: new Date().getMonth() + 1,
  githubAccounts: null,
  providerAccounts: {},
  selectedAccounts: {},
  githubAccountsLoading: false,
  loginSession: null,
  selectedGithubAccount: null,
  loadingModels: new Set(),
  refreshing: false,
  startup: null,
  startupSeq: 0,
  changingStartup: false,
  startupMessage: '',
  currentLog: null,
  drawerSeq: 0,
  clientPreview: null,
  restorePreview: null,
  compareLeft: '',
  compareRight: '',
};

const elements = {};
let drawerReturnFocus = null;
let refreshTimer;
let reconnectTimer;
let renewingSession;
let composingField = null;
let renderDeferred = false;

function isComposing(event) {
  // WebKit can report the IME's final key as 229 outside the composition event pair.
  return event.isComposing || event.keyCode === 229 || event.target === composingField;
}

function readView() {
  const [view] = window.location.hash.slice(1).split('?');
  return Object.hasOwn(VIEW_META, view) ? view : 'overview';
}

async function gatewayFetch(path, options) {
  try {
    return await fetch(path, { credentials: 'same-origin', cache: 'no-store', ...options });
  } catch (error) {
    if (options?.signal?.aborted) throw error;
    if (error.name !== 'TypeError' && error.name !== 'TimeoutError') throw error;
    elements.offline.hidden = false;
    elements.lastUpdated.textContent = '连接中断';
    reconnectTimer ??= setInterval(() => {
      if (!document.hidden) loadState({ silent: true });
    }, 5000);
    throw new Error('无法连接本机网关。请确认网关已启动，连接恢复后再试。', { cause: error });
  }
}

async function api(path, options = {}, renewed = false) {
  const response = await gatewayFetch(path, options);
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`服务返回了无法解析的响应（HTTP ${response.status}）。`);
  }
  if (!response.ok) {
    if (payload?.error?.code === 'ADMIN_SESSION_REQUIRED' && !renewed) {
      // A restarted gateway has no previous sessions. Never replay a write.
      renewingSession ??= gatewayFetch('/admin', { signal: AbortSignal.timeout(10000) })
        .then(page => page.ok).finally(() => { renewingSession = null; });
      if (await renewingSession && (!options.method || options.method === 'GET')) {
        return api(path, options, true);
      }
    }
    const error = new Error(payload?.error?.message || `请求失败（HTTP ${response.status}）。`);
    error.code = payload?.error?.code;
    error.requestId = payload?.error?.requestId || null;
    error.phase = payload?.error?.phase || null;
    throw error;
  }
  return payload;
}

async function post(path, body, { signal } = {}) {
  return api(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
}

function navigate(view) {
  if (!Object.hasOwn(VIEW_META, view)) return;
  store.view = view;
  if (window.location.hash !== `#${view}`) history.pushState(null, '', `#${view}`);
  renderCurrent();
  window.scrollTo(0, 0);
  document.body.classList.remove('sidebar-open');
  elements.page.focus({ preventScroll: true });
  if (view === 'models') {
    ensureGithubAccounts().then(() => ensureModels(store.selectedProvider));
  }
  if (view === 'connections') {
    ensureGithubAccounts();
  }
  if (view === 'clients') {
    ensureGithubAccounts();
    clientHub.refresh();
  }
  if (view === 'diagnostics') {
    ensureLogs();
  }
  if (view === 'settings') void refreshStartup();
  if (view === 'usage') {
    ensureUsagePage();
  }
  if (view === 'overview') {
    ensureGithubAccounts();
    ensureOverviewUsage();
  }
}

function providerName(provider) {
  if (provider === 'unified') return '统一 Gateway';
  const state = store.snapshot?.providers?.find(item => item.id === provider);
  if (state) return state.shortName || state.name;
  return {
    m365: 'Microsoft 365',
    agnes: 'Agnes',
    github: 'GitHub Copilot',
    'microsoft-ghe': 'Microsoft GHE',
    'msft-ghe': 'MSFT GHE',
    'github-emu': 'GitHub Microsoft EMU',
    'github-personal': 'GitHub Personal',
  }[provider] || '未识别';
}

function providerLogo(provider, small = false) {
  return `<span class="provider-logo ${provider === 'm365' ? 'm365' : ''} ${small ? 'small' : ''}">${
    provider === 'zhipu' ? 'GLM'
      : provider === 'agnes' ? 'A' : provider === 'm365' ? 'M' : provider === 'microsoft-ghe' ? 'MS' : provider === 'msft-ghe' ? 'MF' : 'GH'
  }</span>`;
}

function providerState(provider = store.selectedProvider) {
  return store.snapshot?.providers?.find(item => item.id === provider) || null;
}

function providerAccountState(provider = store.selectedProvider) {
  return store.providerAccounts[provider]
    || providerState(provider)
    || { accounts: [], defaultAccount: null };
}

function accountValue(account) {
  return account?.login || account?.id || '';
}

function selectedProviderAccount(provider = store.selectedProvider) {
  if (provider === 'unified') return null;
  const state = providerAccountState(provider);
  const selected = store.selectedAccounts[provider];
  return state.accounts?.some(account => accountValue(account) === selected)
    ? selected
    : state.defaultAccount
      || accountValue(state.accounts?.[0])
      || null;
}

function syncProviderSelection() {
  for (const provider of store.snapshot?.providers || []) {
    store.providerAccounts[provider.id] = provider;
    const current = store.selectedAccounts[provider.id];
    if (!current || !provider.accounts?.some(account => accountValue(account) === current)) {
      store.selectedAccounts[provider.id] = provider.defaultAccount
        || accountValue(provider.accounts?.[0])
        || null;
    }
  }
  const state = providerState();
  store.selectedGithubAccount = state?.kind === 'github'
    ? selectedProviderAccount()
    : null;
  store.githubAccounts = state?.kind === 'github' ? providerAccountState() : null;
}

function pauseRefresh() {
  return document.hidden || !elements.drawerLayer.hidden
    || elements.page.querySelector('details[open], input:focus, select:focus, textarea:focus, [aria-expanded="true"]')
    || !window.getSelection()?.isCollapsed;
}

async function loadState({ silent = false, automatic = false, clientRefresh } = {}) {
  if (store.refreshing) return;
  store.refreshing = true;
  elements.refresh?.classList.add('loading');
  elements.refresh?.setAttribute('disabled', '');
  try {
    const next = await api('/admin/api/state', { signal: AbortSignal.timeout(15000) });
    const recovered = !elements.offline.hidden;
    if (automatic && pauseRefresh() && !recovered) return;
    clearInterval(reconnectTimer);
    reconnectTimer = null;
    elements.offline.hidden = true;
    store.snapshot = next;
    if (next.gateway.development) {
      document.documentElement.dataset.development = 'true';
      document.querySelector('.environment-tag').textContent = 'DEV';
    }
    const activeProviders = store.snapshot.providers || [];
    if (store.selectedProvider !== 'unified'
      && !activeProviders.some(provider => provider.id === store.selectedProvider && provider.supported)) {
      store.selectedProvider = 'unified';
    }
    syncProviderSelection();
    const host = new URL(store.snapshot.gateway.url).host;
    elements.sidebarUrl.textContent = host;
    elements.lastUpdated.textContent = `更新于 ${formatTime(store.snapshot.serverTime)}`;
    const counts = accountSummary();
    elements.connectionDot.classList.toggle('warning', counts.issues.length > 0);
    elements.modelCount.textContent = counts.models ?? '—';
    if (automatic && ['models', 'diagnostics'].includes(store.view)) {
      if (store.view === 'diagnostics') await ensureLogs(true, true);
      return;
    }
    renderCurrent();
    if (recovered) void clientHub.reconnect();
    if (store.view === 'settings') void refreshStartup();
    if (store.view === 'clients') void refreshClients(clientRefresh);
    if (store.view === 'overview') ensureOverviewUsage();
    if (store.view === 'usage') ensureUsagePage();
  } catch (error) {
    if (elements.offline.hidden) elements.lastUpdated.textContent = '刷新失败';
    if (!silent) showToast('无法加载控制台', errorMessage(error), true);
    if (!store.snapshot) renderLoadError(error);
  } finally {
    store.refreshing = false;
    elements.refresh?.classList.remove('loading');
    elements.refresh?.removeAttribute('disabled');
  }
}

function renderLoadError(error) {
  elements.page.innerHTML = `${pageHeader(VIEW_META.overview)}
    <div class="panel">${emptyState('控制台连接失败', errorMessage(error),
      '<button class="button" data-action="refresh-state">重新连接</button>')}</div>`;
}

async function loadGatewayUsage(range = store.usageRange, force = false, overview = store.view === 'overview' && range === '24h') {
  if (store.view === 'usage' && !overview && (store.usageTab !== 'gateway' || range !== store.usageRange)) return;
  const provider = overview || store.selectedProvider === 'unified' ? null : store.selectedProvider;
  const account = provider ? selectedProviderAccount(provider) : null;
  const cache = store.usageByRange;
  const cacheKey = `${provider || 'all'}:${account || 'default'}:${range}`;
  const trendModel = overview ? store.trendModel : '';
  if (store.usageLoading && store.usageRequest?.cache === cache && store.usageRequest.key === cacheKey
    && store.usageRequest.trendModel === trendModel) return;
  const request = { cache, key: cacheKey, trendModel };
  store.usageRequest = request;
  if (force && !overview) delete cache[cacheKey];
  store.usageLoading = true;
  store.usageError = null;
  if (store.view === 'usage' || store.view === 'overview') renderCurrent();
  try {
    const query = new URLSearchParams({
      range,
      ...(trendModel ? { trendModel } : {}),
      ...(provider ? { provider } : {}),
      ...(account ? { account } : {}),
    });
    const result = await api(`/admin/api/usage?${query}`);
    if (store.usageRequest === request) {
      cache[cacheKey] = result;
      if (trendModel && !result.byModel.some(item => item.model === trendModel)) store.trendModel = '';
    }
    return result;
  } catch (error) {
    if (store.usageRequest === request && cache === store.usageByRange) store.usageError = error;
    return null;
  } finally {
    if (store.usageRequest === request) {
      store.usageLoading = false;
      if (store.view === 'overview' || (store.view === 'usage' && store.usageTab === 'gateway')) renderCurrent();
    }
  }
}

function usageAccounts() {
  return store.snapshot.providers.filter(item => item.supported && item.kind === 'github'
    && (store.selectedProvider === 'unified' || item.id === store.selectedProvider))
    .flatMap(item => (providerAccountState(item.id).accounts || [])
      .map(account => ({ provider: item.id, account: accountValue(account) }))
      .filter(row => row.account));
}

async function loadQuota(force = false) {
  if (store.view !== 'usage' || store.usageTab !== 'quota') return;
  const rows = usageAccounts();
  const key = JSON.stringify(rows);
  if (!force && store.quota?.key === key && store.quota.rows.some(row => !row.done)) return;
  const batch = { key, rows };
  store.quota = batch;
  renderCurrent();
  await Promise.all(rows.map(async row => {
    const query = new URLSearchParams({ ...row, ...(force ? { refresh: 'true' } : {}) });
    try {
      row.data = await api(`/admin/api/quota?${query}`);
    } catch (error) {
      row.error = error;
    } finally {
      row.done = true;
      if (store.quota === batch && store.view === 'usage' && store.usageTab === 'quota') renderCurrent();
    }
  }));
}

function billingIdentity() {
  return JSON.stringify([store.selectedProvider, selectedProviderAccount()]);
}

async function loadBillingScopes(force = false) {
  if (providerState()?.kind !== 'github' || !selectedProviderAccount()) return null;
  const key = billingIdentity();
  const previous = store.billingContext;
  if (!force && previous?.key === key && previous.cache === store.usageByRange
    && (store.billingScopes || previous.loading)) return store.billingScopes;
  const context = { key, cache: store.usageByRange, loading: true };
  store.billingContext = context;
  store.billingScopes = null;
  store.billingRequest = null;
  store.billing = null;
  store.billingError = null;
  store.billingLoading = false;
  renderCurrent();
  const query = new URLSearchParams({
    provider: store.selectedProvider,
    ...(selectedProviderAccount() ? { account: selectedProviderAccount() } : {}),
    ...(force ? { refresh: 'true' } : {}),
  });
  try {
    const result = await api(`/admin/api/billing/scopes?${query}`);
    if (store.billingContext !== context || context.cache !== store.usageByRange || key !== billingIdentity()) return null;
    store.billingScopes = result;
    if (previous?.key !== key || store.billingScope !== 'organization'
      || !result.organizations?.includes(store.billingAccount)) {
      store.billingScope = 'user';
      store.billingAccount = result.user?.login || null;
    }
    return result;
  } catch (error) {
    if (store.billingContext === context) store.billingError = error;
    return null;
  } finally {
    context.loading = false;
    if (store.billingContext === context && store.view === 'usage' && store.usageTab === 'billing') renderCurrent();
  }
}

async function loadBilling(force = false) {
  const context = store.billingContext;
  if (store.view !== 'usage' || store.usageTab !== 'billing' || !store.billingScopes
    || !store.billingAccount || context?.key !== billingIdentity() || context.cache !== store.usageByRange) return null;
  const key = `${context.key}:${store.billingScope}:${store.billingAccount}:${store.billingYear}:${store.billingMonth}`;
  if (!force && store.billing?.key === key) return store.billing;
  if (store.billingLoading && store.billingRequest?.key === key) return;
  const request = { key };
  store.billingRequest = request;
  store.billing = null;
  store.billingLoading = true;
  store.billingError = null;
  if (store.view === 'usage') renderCurrent();
  try {
    const provider = store.selectedProvider;
    const account = selectedProviderAccount();
    const query = new URLSearchParams({
      scope: store.billingScope,
      account: store.billingAccount,
      year: String(store.billingYear),
      month: String(store.billingMonth),
      provider,
      ...(account ? { githubAccount: account } : {}),
      ...(force ? { refresh: 'true' } : {}),
    });
    const result = await api(`/admin/api/billing?${query}`);
    if (store.billingRequest !== request || context.cache !== store.usageByRange) return null;
    store.billing = { ...result, key };
    return store.billing;
  } catch (error) {
    if (store.billingRequest !== request || context.cache !== store.usageByRange) return null;
    store.billingError = error;
    store.billing = null;
    return null;
  } finally {
    if (store.billingRequest === request) {
      store.billingLoading = false;
      if (store.view === 'usage' && store.usageTab === 'billing') renderCurrent();
    }
  }
}

async function ensureOverviewUsage() {
  return loadGatewayUsage('24h', true, true);
}

async function loadUsageHistory(force = false) {
  if (!force && store.usageHistory && !store.usageHistoryError) return store.usageHistory;
  store.usageHistoryLoading = true;
  store.usageHistoryError = null;
  if (store.view === 'usage' && store.usageTab === 'history') renderCurrent();
  try {
    store.usageHistory = await api('/admin/api/usage/history?days=365');
    return store.usageHistory;
  } catch (error) {
    store.usageHistoryError = error;
    return null;
  } finally {
    store.usageHistoryLoading = false;
    if (store.view === 'usage' && store.usageTab === 'history') renderCurrent();
  }
}

async function updateHistorySettings(changes) {
  try {
    store.usageHistory = await post('/admin/api/usage/history/settings', { ...changes, confirm: true });
    showToast('长期用量设置已更新', store.usageHistory.enabled ? `保留 ${store.usageHistory.retentionDays} 天` : '已暂停本机长期汇总');
    if (store.view === 'usage' && store.usageTab === 'history') renderCurrent();
  } catch (error) {
    showToast('设置保存失败', errorMessage(error), true);
    if (store.view === 'usage' && store.usageTab === 'history') renderCurrent();
  }
}

async function clearHistoryRecords() {
  if (!window.confirm('清空本机长期汇总？已有审计日志不删除，也不再回填到长期趋势。')) return;
  try {
    store.usageHistory = await post('/admin/api/usage/history/clear', { confirm: true });
    showToast('长期用量记录已清空', '已保留汇总设置和清理时间。');
    if (store.view === 'usage' && store.usageTab === 'history') renderCurrent();
  } catch (error) {
    showToast('清空失败', errorMessage(error), true);
  }
}

async function ensureUsagePage(force = false) {
  if (store.view !== 'usage') return;
  const tab = store.usageTab;
  const provider = store.selectedProvider;
  if (tab === 'history') return loadUsageHistory(force);
  if (tab === 'gateway' && provider === 'unified') return loadGatewayUsage(store.usageRange, true);
  if (tab === 'billing' && providerState()?.kind !== 'github') return;
  if (tab === 'quota' && provider !== 'unified' && providerState()?.kind !== 'github') return;
  await ensureGithubAccounts();
  if (store.view !== 'usage' || tab !== store.usageTab || provider !== store.selectedProvider) return;
  if (tab === 'gateway') return loadGatewayUsage(store.usageRange, true);
  if (tab === 'quota') return loadQuota(force);
  const scopes = await loadBillingScopes(force);
  if (scopes && scopes === store.billingScopes) await loadBilling(force);
}

async function refreshUsage() {
  return ensureUsagePage(true);
}

async function loadGithubAccounts(force = false) {
  if (!force && Object.keys(store.providerAccounts).length) return store.providerAccounts;
  if (store.githubAccountsLoading) return store.githubAccountsPromise;
  store.githubAccountsLoading = true;
  const promise = api(`/admin/api/providers/accounts${force ? '?refresh=true' : ''}`);
  store.githubAccountsPromise = promise;
  try {
    const result = await promise;
    for (const provider of result.data || []) {
      store.providerAccounts[provider.providerId || provider.id] = provider;
      const id = provider.providerId || provider.id;
      const existing = store.snapshot?.providers?.find(item => item.id === id);
      if (existing) Object.assign(existing, {
        hostError: provider.hostError || null,
        accounts: provider.accounts || [],
        unassignedAccounts: provider.unassignedAccounts || [],
        defaultAccount: provider.defaultAccount || null,
        activeAccount: provider.activeAccount || null,
        accountCount: provider.accounts?.length || 0,
        accountConfigured: Boolean(provider.accounts?.length),
      });
    }
    syncProviderSelection();
    await loadState({ silent: true });
    return result.data || [];
  } catch (error) {
    showToast('无法读取 Provider 账户', errorMessage(error), true);
    return null;
  } finally {
    store.githubAccountsLoading = false;
    store.githubAccountsPromise = null;
    if (['connections', 'models', 'clients', 'usage', 'overview'].includes(store.view)) renderCurrent();
  }
}

async function ensureGithubAccounts() {
  if (Object.keys(store.providerAccounts).length) return store.providerAccounts;
  return loadGithubAccounts();
}

function resetAccountData() {
  store.usageByRange = {};
  store.quota = null;
  store.quotaError = null;
  store.billingScopes = null;
  store.billing = null;
  store.billingError = null;
  store.billingAccount = null;
  store.models = {};
  store.modelCatalogs = {};
}

async function selectProviderAccount(provider, account) {
  if (!provider || !account || selectedProviderAccount(provider) === account) return;
  store.selectedAccounts[provider] = account;
  syncProviderSelection();
  resetAccountData();
  renderCurrent();
  if (store.view === 'models') await ensureModels(provider, true);
  if (store.view === 'usage') await ensureUsagePage();
  if (store.view === 'overview') await ensureOverviewUsage();
}

async function selectGithubAccount(account) {
  return selectProviderAccount(store.selectedProvider, account);
}

async function setDefaultProviderAccount(provider, account) {
  try {
    await post('/admin/api/providers/accounts/default', { provider, account, confirm: true });
    store.selectedAccounts[provider] = account;
    await loadGithubAccounts(true);
    resetAccountData();
    await loadState({ silent: true });
    showToast('默认账户已更新', `${providerName(provider)} / ${account} 将用于未指定账户的请求。`);
  } catch (error) {
    showToast('无法更新默认账户', errorMessage(error), true);
  }
}

async function setDefaultGithubAccount(account) {
  return setDefaultProviderAccount(store.selectedProvider, account);
}

function renderCurrent() {
  if (!store.snapshot) return;
  const page = elements.page;
  if (page.dataset.view === store.view && page.contains(composingField)) {
    renderDeferred = true;
    return;
  }
  renderDeferred = false;
  document.querySelectorAll('.nav-item[data-view]').forEach(button => {
    const active = button.dataset.view === store.view;
    button.classList.toggle('active', active);
    button.setAttribute('aria-current', active ? 'page' : 'false');
  });
  document.title = `${VIEW_META[store.view].title} · Rockfox Camp${store.snapshot.gateway.development ? ' Dev' : ''}`;
  const renderers = {
    overview: renderOverview,
    connections: renderConnections,
    models: renderModels,
    clients: renderClients,
    usage: renderUsage,
    diagnostics: renderDiagnostics,
    settings: renderSettings,
  };
  const active = document.activeElement;
  const preserve = page.dataset.view === store.view && page.contains(active);
  const scroll = page.scrollTop;
  const expanded = [...page.querySelectorAll('.settings-grid details[id][open]')].map(item => item.id);
  page.dataset.view = store.view;
  elements.page.innerHTML = renderers[store.view]();
  if (store.view === 'settings') {
    for (const id of expanded) document.getElementById(id).open = true;
  }
  elements.page.scrollTop = scroll;
  if (preserve && active !== page) {
    const replacement = active.id ? document.getElementById(active.id)
      : [...page.querySelectorAll('[data-action]')].find(el =>
        el.dataset.action === active.dataset.action && JSON.stringify(el.dataset) === JSON.stringify(active.dataset));
    replacement?.focus({ preventScroll: true });
    if (replacement && active.selectionStart != null && replacement.setSelectionRange) {
      replacement.setSelectionRange(active.selectionStart, active.selectionEnd);
    }
  }
}

function accountSummary() {
  return accountSummaryFromProviders(availableProviders(), { providerName, accountValue });
}

function renderOverview() {
  const { gateway, recent, metrics } = store.snapshot;
  const address = `${gateway.url}/v1`;
  const counts = accountSummary();
  const usage = store.usageByRange['all:default:24h'];
  const activity = recent.filter(record => ['chat', 'messages', 'responses', 'models'].includes(record.action)).slice(0, 5);

  if (!counts.total) {
    if (gateway.development) {
      return `${pageHeader(VIEW_META.overview)}
        <section class="onboarding-card">
          <h2>Rockfox Camp Dev</h2>
          <p>Dev 使用独立的 Agnes 账户和模型目录。确认接入后，本机客户端会改用 Dev 网关。</p>
          <button class="button" data-view-target="connections">前往供应商连接</button>
        </section>`;
    }
    return `${pageHeader(VIEW_META.overview, `网关 ${statusBadge(gateway.status)}`)}
      <section class="gateway-address">
        <span>统一 API 地址</span><code>${esc(address)}</code>
        <button class="button small" data-action="copy-text" data-text="${esc(address)}">${icon('copy')}复制地址</button>
      </section>
      <section class="onboarding-card">
        <h2>开始使用 Rockfox Camp</h2>
        <p>本地网关已就绪。完成以下三步即可让 Codex、Claude Desktop 或 VS Code 通过本机路由访问模型。</p>
        <div class="onboarding-steps">
          <div class="onboarding-step"><strong>1. 添加供应商账户</strong><span>选择供应商，按提示登录或添加 API Key。</span></div>
          <div class="onboarding-step"><strong>2. 核对模型和协议</strong><span>查看模型目录。实际推理可能消耗额度。</span></div>
          <div class="onboarding-step"><strong>3. 接入客户端</strong><span>预览差异并备份原配置后写入客户端。</span></div>
        </div>
        <div class="onboarding-actions">
          <button class="button" data-view-target="connections">添加账户</button>
          <button class="button secondary" data-view-target="clients">查看客户端接入</button>
        </div>
      </section>`;
  }

  const clientSuccessValue = metrics?.successRate === null || metrics?.successRate === undefined
    ? (metrics?.totalRequests ? '样本不足' : '暂无请求')
    : formatPercent(metrics.successRate, 1);
  const clientSuccessDetail = metrics
    ? `近 1 小时 · 仅客户端 ${metrics.totalRequests} 次${metrics.checkCount ? `（不含 ${metrics.checkCount} 次后台测试）` : ''}`
    : '近 1 小时客户端请求';
  const latencyValue = formatDuration(metrics?.p95LatencyMs);
  const latencyDetail = `近 1 小时 · ${metrics?.latencySamples ?? 0} 次客户端成功耗时`;

  return `${pageHeader(VIEW_META.overview, `网关 ${statusBadge(gateway.status)}`)}
    <section class="gateway-address">
      <span>统一 API 地址</span><code>${esc(address)}</code>
      <button class="button small" data-action="copy-text" data-text="${esc(address)}">${icon('copy')}复制地址</button>
    </section>
    ${counts.issues.length ? `<section class="gateway-notices" role="status">
      ${icon('alert')}
      <div class="gateway-notice-list">
        ${counts.issues.map(item => `<div class="gateway-notice-item">
          <strong>${esc(item.label)}</strong>
          <span>${esc(item.status)}</span>
          ${item.stale && item.lastSuccessAt ? `<small>保留缓存 ${esc(relativeTime(item.lastSuccessAt))}</small>` : ''}
          ${item.error ? `<small>${esc(ERROR_LABELS[item.error] || item.error)}</small>` : ''}
          ${item.provider === 'zhipu' && item.status === '待验证'
            ? `<button class="button small secondary" data-action="zhipu-guide" data-account="${esc(item.account)}">接入说明</button>`
            : `<button class="button small secondary" data-action="refresh-provider" data-provider="${esc(item.provider)}" data-account="${esc(item.account)}">${icon('refresh')}刷新目录</button>`}
        </div>`).join('')}
      </div>
      <button class="panel-link" data-view-target="connections">管理账户 ${icon('arrow')}</button>
    </section>` : ''}
    <section class="gateway-stats">
      ${overviewMetric('已连接账户', `${counts.connected} / ${counts.total}`, `${counts.usable} 个最近推理成功${counts.issues.length ? ` · ${counts.issues.length} 项待处理` : ''}`)}
      ${overviewMetric('模型目录', counts.models ?? '—', counts.staleCount ? `${counts.staleCount} 个账户使用陈旧缓存` : '按账户目录汇总')}
      ${overviewMetric('客户端成功率', clientSuccessValue, clientSuccessDetail)}
      ${overviewMetric('响应延迟 P95', latencyValue, latencyDetail)}
    </section>
    ${renderHealthAnalysisPanel(store.snapshot.health)}
    ${renderOverviewTrend(usage)}
    <section class="panel home-section">
      <header class="panel-header"><h2>最近请求</h2>
        <button class="panel-link" data-view-target="diagnostics">查看诊断 ${icon('arrow')}</button></header>
      ${activity.length ? requestTable(activity, true) : emptyState('暂无请求', '最近的模型查询与推理请求会显示在这里。', '', true)}
    </section>`;
}

function renderConnections() {
  const providers = store.snapshot.providers;
  const connected = providers.filter(provider => provider.accounts?.length);
  const missingCli = providers.some(provider => provider.kind === 'github' && provider.hostError === 'GITHUB_CLI_NOT_FOUND');
  const zhipuError = providers.find(provider => provider.id === 'zhipu')?.hostError;
  const options = providers.map(provider => {
    const reason = !provider.supported ? '（当前平台不支持）'
      : provider.kind === 'github' && missingCli ? '（需安装 GitHub CLI）' : '';
    return `<option value="${esc(provider.id)}" ${reason ? 'disabled' : ''}>${esc(provider.shortName || provider.name)}${provider.host ? ` · ${esc(provider.host)}` : ''}${reason}</option>`;
  }).join('');
  return `${pageHeader(VIEW_META.connections, `
    <label class="button add-account-picker">添加账户${icon('chevron')}
      <select id="addAccountProvider" aria-label="添加账户，选择供应商">
        <option value="" disabled selected>选择供应商</option>${options}
      </select>
    </label>
  `)}
    ${zhipuError ? `<div class="callout error" role="alert">${esc(ERROR_LABELS[zhipuError] || zhipuError)}</div>` : ''}
    ${store.snapshot.gateway.development ? `<p class="callout" role="status">Dev 测试环境 · 只连接在这里添加的 Agnes 账户。验证密钥只读取目录，测试推理会请求真实服务并可能消耗额度。</p>` : ''}
    ${missingCli ? `<div class="callout" role="status">
      <span>连接 GitHub 需要 GitHub CLI。安装完成后，回到这里重新检测。</span>
      <a href="https://cli.github.com/" target="_blank" rel="noopener noreferrer">前往官方安装页 ↗</a>
      <button class="button secondary small" data-action="check-github-cli">重新检测</button></div>` : ''}
    ${renderProviderAccountsView({
      providers: connected,
      unassigned: providerState('github-personal')?.unassignedAccounts || [],
      gatewayUrl: store.snapshot.gateway.url,
      loadingModels: store.loadingModels,
      accountValue,
      providerEndpoint,
      providerLogo,
      modelCacheKey,
    })}`;
}

function availableProviders() {
  return (store.snapshot?.providers || []).filter(provider => provider.supported);
}

function smokeProviders() {
  return [
    { id: 'unified', name: '统一 Gateway' },
    ...availableProviders(),
  ];
}

function modelCacheKey(
  provider = store.selectedProvider,
  account = selectedProviderAccount(provider),
) {
  return `${provider}:${account || 'default'}`;
}

function accountModelOptions(provider = store.selectedProvider) {
  const state = providerAccountState(provider);
  const selected = selectedProviderAccount(provider);
  return (state.accounts || []).map(account => {
    const id = accountValue(account);
    return `<option value="${esc(id)}" ${id === selected ? 'selected' : ''}>${esc(account.label || id)}${account.isDefault ? ' · 默认' : ''}</option>`;
  }).join('');
}

function providerEndpoint(provider, account, suffix = '/v1') {
  if (provider === 'unified') return `${store.snapshot.gateway.url}${suffix}`;
  if (account) {
    if (provider === 'github') {
      return `${store.snapshot.gateway.url}/github/accounts/${encodeURIComponent(account)}${suffix}`;
    }
    return `${store.snapshot.gateway.url}/providers/${provider}/accounts/${encodeURIComponent(account)}${suffix}`;
  }
  return provider === 'github' || provider === 'm365'
    ? `${store.snapshot.gateway.url}/${provider}${suffix}`
    : `${store.snapshot.gateway.url}/providers/${provider}${suffix}`;
}

function renderModels() {
  const providers = store.snapshot.providers;
  const scopes = providers.map(provider => {
    const name = provider.shortName || provider.name || provider.id;
    const accounts = providerAccountState(provider.id).accounts || [];
    const current = selectedProviderAccount(provider.id);
    return `<optgroup label="${esc(name)}" ${provider.supported ? '' : 'disabled'}>
      ${(accounts.length ? accounts : [null]).map(account => {
        const id = accountValue(account);
        const label = account ? `${name} · ${account.label || id}${account.isDefault ? '（默认）' : ''}` : name;
        return `<option value="${esc(modelCacheKey(provider.id, id))}" data-provider="${esc(provider.id)}" data-account="${esc(id)}"
          ${provider.id === store.selectedProvider && (!id || id === current) ? 'selected' : ''}>${esc(label)}</option>`;
      }).join('')}
    </optgroup>`;
  }).join('');
  const selected = providers.find(provider => provider.id === store.selectedProvider);
  return `${pageHeader(VIEW_META.models, `
    <button class="button secondary" data-action="open-model-compare">多账户对比</button>
    <button class="button secondary" data-action="refresh-provider" data-provider="${esc(store.selectedProvider)}">${icon('refresh')}刷新目录</button>
    <button class="button" data-action="open-provider-test" data-provider="${esc(store.selectedProvider)}" ${store.selectedProvider === 'unified' || selected?.supported ? '' : 'disabled'}>${icon('bolt')}测试推理</button>
  `)}
  <section class="panel model-catalog">
    <div class="model-toolbar">
      <select class="filter-select" id="modelScope" aria-label="供应商与账户">
        <option value="unified" data-provider="unified" ${store.selectedProvider === 'unified' ? 'selected' : ''}>统一入口 · 全部账户</option>
        ${scopes}
      </select>
      <label class="search-box">${icon('search')}<input id="modelSearch" type="search" placeholder="搜索模型 ID 或名称" value="${esc(store.modelSearch)}" autocomplete="off" aria-label="搜索模型"></label>
      <select class="filter-select" id="wireFilter" aria-label="按协议筛选">
        <option value="all" ${store.wireFilter === 'all' ? 'selected' : ''}>全部协议</option>
        <option value="responses" ${store.wireFilter === 'responses' ? 'selected' : ''}>Responses</option>
        <option value="messages" ${store.wireFilter === 'messages' ? 'selected' : ''}>Messages</option>
        <option value="chat" ${store.wireFilter === 'chat' ? 'selected' : ''}>Chat</option>
        <option value="embeddings" ${store.wireFilter === 'embeddings' ? 'selected' : ''}>Embeddings</option>
        <option value="images" ${store.wireFilter === 'images' ? 'selected' : ''}>Images</option>
        <option value="decisions" ${store.wireFilter === 'decisions' ? 'selected' : ''}>Decisions</option>
        <option value="systemone" ${store.wireFilter === 'systemone' ? 'selected' : ''}>SystemOne</option>
      </select>
      <div class="segmented" role="group" aria-label="显示方式">
        ${[['table', '表格'], ['compact', '紧凑']].map(([layout, label]) =>
          `<button class="segment ${store.modelLayout === layout ? 'active' : ''}" data-action="model-layout"
            data-layout="${layout}" aria-pressed="${store.modelLayout === layout}">${label}</button>`).join('')}
      </div>
    </div>
    <div class="category-filter-bar" role="group" aria-label="按模型类别筛选">
      ${[
        ['chat', 'Chat'],
        ['embedding', 'Embedding'],
        ['image', 'Image Gen'],
        ['decision', 'Decision'],
        ['others', 'Others（暂不对外提供）'],
      ].map(([key, label]) => `<label class="category-pill ${store.modelCategories.has(key) ? 'active' : ''} ${key === 'others' ? 'others' : ''}">
        <input type="checkbox" data-category-filter="${key}" ${store.modelCategories.has(key) ? 'checked' : ''}>
        <span>${label}</span>
      </label>`).join('')}
    </div>
    <div id="modelTableRegion">${renderModelTable()}</div>
  </section>`;
}

function renderModelTable() {
  // Toggle events are asynchronous. Capture the current DOM before replacing it.
  for (const group of elements.page.querySelectorAll('.catalog-group[data-group]')) {
    if (group.open) store.collapsedGroups.delete(group.dataset.group);
    else store.collapsedGroups.add(group.dataset.group);
  }
  const key = modelCacheKey();
  return renderModelTableContent({
    loading: store.loadingModels.has(key),
    models: store.models[key],
    provider: store.snapshot.providers.find(item => item.id === store.selectedProvider),
    selectedProvider: store.selectedProvider,
    selectedAccount: selectedProviderAccount(),
    catalogResult: store.modelCatalogs[key],
    collapsedGroups: store.collapsedGroups,
    search: store.modelSearch,
    categories: store.modelCategories,
    wireFilter: store.wireFilter,
    layout: store.modelLayout,
    providerName,
  });
}

async function ensureModels(provider, force = false, account = selectedProviderAccount(provider)) {
  const selected = store.snapshot?.providers.find(item => item.id === provider);
  if (provider !== 'unified' && !selected?.supported) return;
  const cacheKey = modelCacheKey(provider, account);
  if (!force && Object.hasOwn(store.models, cacheKey)) return store.models[cacheKey];
  if (store.loadingModels.has(cacheKey)) return;
  store.loadingModels.add(cacheKey);
  if (store.view === 'connections') renderCurrent();
  if (store.view === 'models') {
    const region = document.querySelector('#modelTableRegion');
    if (region) region.innerHTML = renderModelTable();
  }
  try {
    const query = new URLSearchParams({
      provider,
      ...(account ? { account } : {}),
      ...(force ? { refresh: 'true' } : {}),
    });
    const result = await api(`/admin/api/models?${query}`);
    store.models[cacheKey] = result.data || [];
    store.modelCatalogs[cacheKey] = result;
    if (force && (result.stale || result.refresh?.ok === false)) {
      const code = result.refresh?.error || result.refresh_error?.code || 'CATALOG_STALE';
      showToast(`${providerName(provider)} 刷新失败`, `${ERROR_LABELS[code] || code}（保留上次成功缓存）`, true);
    }
    if (force) await loadState({ silent: true });
    else void loadState({ silent: true });
    return store.models[cacheKey];
  } catch (error) {
    delete store.models[cacheKey];
    delete store.modelCatalogs[cacheKey];
    showToast(`${providerName(provider)} 验证失败`, errorMessage(error), true);
    await loadState({ silent: true });
    return null;
  } finally {
    store.loadingModels.delete(cacheKey);
    if (store.view === 'connections') renderCurrent();
    if (store.view === 'models') {
      const region = document.querySelector('#modelTableRegion');
      if (region) region.innerHTML = renderModelTable();
    }
  }
}

async function openModelDrawer(provider, modelId, account = '', listModelId = '') {
  const list = store.models[modelCacheKey(store.selectedProvider)] || store.models[modelCacheKey(provider, account)] || [];
  const model = list.find(item =>
    (listModelId && item.id === listModelId)
    || (item.id === modelId && (!account || (item.providerAccount || item.githubAccount || '') === account))
    || ((item.catalogModelId || item.id) === modelId
      && (!provider || provider === 'unified' || item.provider === provider || !item.provider)
      && (!account || (item.providerAccount || item.githubAccount || '') === account)));
  if (!model) return;
  const exactProvider = model.provider || provider;
  const exactAccount = model.providerAccount || model.githubAccount || account || '';
  const exactModel = model.catalogModelId || model.id;
  const seq = ++store.drawerSeq;
  openDrawer({
    eyebrow: `${providerName(exactProvider)}${exactAccount ? ` · ${exactAccount}` : ''} · 模型详情`,
    title: model.display_name || model.name || model.id,
    body: '<div class="loading-shell"><div class="skeleton skeleton-card"></div></div>',
    footer: '',
  });
  const usage = await loadGatewayUsage('30d', true);
  if (store.drawerSeq !== seq || elements.drawerLayer.hidden) return;
  renderModelDrawer(model, exactProvider, usage, exactAccount, exactModel);
}

function renderModelDrawer(model, provider, usage, account = '', exactModelId = model.catalogModelId || model.id) {
  const { body, footer } = renderModelDrawerParts({
    model, provider, usage, account, exactModelId, providerName,
  });
  elements.drawerBody.innerHTML = body;
  elements.drawerFooter.innerHTML = footer;
}

async function refreshAllProviders() {
  let failures = 0;
  const targets = availableProviders().flatMap(provider =>
    provider.accounts.map(account => [provider.id, accountValue(account)]));
  if (!targets.length) return showToast('尚未添加账户', '请先添加供应商账户。');
  for (const [provider, account] of targets) {
    const models = await ensureModels(provider, true, account);
    const catalogResult = store.modelCatalogs[modelCacheKey(provider, account)];
    if (!models || catalogResult?.stale || catalogResult?.refresh?.ok === false) failures++;
  }
  showToast(failures ? '部分目录刷新失败' : '目录已刷新',
    failures ? `${failures} 个账户未能读取模型目录。` : '已更新各账户的模型目录。',
    Boolean(failures));
}

const clientHub = createHubUI({
  store, elements, api, post, openDrawer, closeDrawer, renderCurrent, showToast, loadState, isComposing,
  configure: id => openClientDrawer(id, true), navigate, ensureModels, openClientDetails, openProviderLoginDrawer,
  refreshClientRows, clientSupplierRoutes,
});

async function refreshClients(button) {
  const link = /^#clients\?(add|job=([\da-f-]{36})|restart=([a-z-]+))$/.exec(location.hash);
  if (!link || !store.snapshot) return clientHub.refresh(button);
  history.replaceState(null, '', '#clients');
  if (!elements.drawerLayer.hidden) {
    showToast('请先完成当前操作', '关闭当前面板后再选择快捷操作。');
    return;
  }
  if (link[1] === 'add') return clientHub.catalog();
  if (link[2]) return clientHub.showJob(link[2]);
  // Deep links can open a confirmation, never execute a restart.
  const seq = store.drawerSeq;
  await clientHub.refresh(button);
  if (store.view !== 'clients' || seq !== store.drawerSeq) return;
  const member = store.snapshot.clientHub.members.find(item => item.id === link[3]);
  if (!member?.restartRequired) return showToast('应用状态已变化', '请重新检测客户端后再操作。');
  confirmClientRestart(member.id);
}

function refreshClientRows() {
  const workspace = document.querySelector('.client-workspace');
  if (!workspace) return;
  const template = document.createElement('template');
  template.innerHTML = renderClients();
  const updated = template.content.querySelector('.client-workspace');
  workspace.querySelector('.client-workspace-head > div').replaceWith(updated.querySelector('.client-workspace-head > div'));
  const rows = updated.querySelectorAll('.client-quick-row');
  workspace.querySelectorAll('.client-quick-row').forEach((row, index) => {
    const next = rows[index];
    if (!next || row.dataset.client !== next.dataset.client) return;
    for (const selector of ['.client-config-title', '.client-state', '.client-quick-actions']) {
      const part = row.querySelector(selector);
      const replacement = next.querySelector(selector);
      if (!part.isEqualNode(replacement) && !part.matches(':focus-within, :active') && !part.querySelector('details[open]')) {
        part.replaceWith(replacement);
      }
    }
  });
}

function renderClients() {
  const { gateway } = store.snapshot;
  const base = `${gateway.url}/v1`;
  const clients = new Map(clientEntries(store.snapshot).map(client => [client.id, client]));
  const members = store.snapshot.clientHub.members;
  const rows = members.map(item => ({ ...item, ...clients.get(item.id), installationLabel: installationLabel(item) }));
  const { historyWindow, unattributed } = store.snapshot.clientHub;
  const notice = formatHistoryNotice(historyWindow);
  const hubError = store.snapshot.clientHub.error;
  const add = '<button class="button" data-action="hub-catalog">＋ 添加客户端</button>';
  return `${pageHeader(VIEW_META.clients, !hubError && members.length ? add : '')}
    ${gateway.development ? `<p class="callout warning">Dev 与正式版共用本机客户端配置。写入后客户端会连接 Dev，退出时不会自动还原。切回正式版时，请在正式版重新配置。</p>` : ''}
    ${pendingConnection(store.snapshot.clientHub)}
    <section class="client-workspace">
      <header class="client-workspace-head">
        <div><h2>我的客户端（${members.length}）</h2><p>已配置不代表调用成功。仅统计近 24 小时可归属的调用。${unattributed ? `另有 ${unattributed} 次未归属。` : ''}</p>
          ${notice ? `<p>${esc(notice)}</p>` : ''}</div>
        ${members.length ? `<div class="actions-inline"><button class="button small secondary" data-action="hub-check-updates">检查更新</button><button class="button small secondary" data-action="hub-refresh">${icon('refresh')}重新检测</button></div>` : ''}
      </header>
      ${hubError ? emptyState('无法读取我的客户端', errorMessage({ code: hubError }))
        : rows.length ? renderClientRows(rows, providerName) : emptyState('还没有添加客户端', '从支持目录中选择客户端，检查本机安装情况并配置网关。', add)}
    </section>
    <details class="client-api">
      <summary>通用 API 接入 · 自定义客户端</summary>
      <p>统一地址汇集所有可用供应商和账户的模型。仅限本机应用和脚本，不支持浏览器直接请求。</p>
      <div class="client-api-base"><strong>Base URL</strong><code>${esc(base)}</code>
        <button class="button secondary small" data-action="copy-text" data-text="${esc(base)}">${icon('copy')}复制地址</button>
      </div>
      <p><strong>API Key</strong>　使用私有数据目录中的 <code>proxy.key</code>，仅在受信任客户端的密钥栏填写，不要使用上游令牌。控制台不显示、复制或轮换密钥。</p>
      <p><strong>模型 ID</strong>　从 <a href="#models">模型目录</a> 或 <code>GET /v1/models</code> 复制完整 ID，格式为 <code>供应商/账户/模型</code>。</p>
      <details><summary>接入示例 · OpenAI 与 Anthropic</summary>
        <p>OpenAI 兼容客户端使用上方 Base URL，按模型支持的协议调用 <code>POST /v1/responses</code> 或 <code>POST /v1/chat/completions</code>。</p>
        <p>自动追加 /v1 的 Anthropic 客户端填写 <code>${esc(gateway.url)}</code>，使用支持 <code>POST /v1/messages</code> 的模型。</p>
        ${codeBlock(gateway.platform === 'win32'
          ? `curl.exe "${base}/models" -H "Authorization: Bearer $env:GATEWAY_API_KEY"`
          : `curl "${base}/models" -H "Authorization: Bearer $GATEWAY_API_KEY"`)}
        <p>命令示例假定本机已安全设置环境变量 GATEWAY_API_KEY。</p>
      </details>
    </details>`;
}

function renderQuotaPanel() {
  const accounts = usageAccounts();
  if (!accounts.length) return emptyState('暂无可比较的 GitHub 账户', '请选择全部 Provider 或已连接的 GitHub Provider。', '', true);
  const rows = store.quota?.key === JSON.stringify(accounts) ? store.quota.rows : accounts;
  return `<section class="usage-comparison">
    <header class="section-header"><div><h2>本周期剩余额度</h2>
      <p>按 GitHub 账户比较 Copilot 高级请求额度。快照包含网关外的消耗，不是官方账单。</p></div></header>
    ${rows.map(({ provider, account, data, done, error }) => {
      const identity = `<div><strong>@${esc(account)}</strong><small>${esc(providerName(provider))}${data ? ` · ${esc(planLabel(data.plan))}` : ''}</small></div>`;
      if (!data) return `<article>${identity}<div class="usage-row-state" role="status">${!done ? '读取中…'
        : error ? `读取失败 · ${esc(errorMessage(error))}` : '暂无额度数据'}</div></article>`;
      const percent = data.unlimited ? null : Number.isFinite(data.percentRemaining) ? data.percentRemaining
        : Number.isFinite(data.usedPercent) ? 100 - data.usedPercent : null;
      const remaining = Number.isFinite(data.remaining) ? formatQuantity(data.remaining) : '—';
      const label = data.unlimited ? '无限制' : percent !== null ? `${Number(percent.toFixed(1))}%`
        : remaining === '—' ? '额度未公开' : `剩余 ${remaining}`;
      return `<article>${identity}
        <div class="usage-balance"><strong>${label}</strong>${percent === null ? '' :
          `<progress max="100" value="${percent}" aria-label="@${esc(account)} 剩余额度"></progress>`}</div>
        <div><small>剩余 / 总额</small>${data.unlimited ? '—' : `${remaining} / ${formatQuantity(data.entitlement)}`}</div>
        <div>${data.resetsAt ? `${esc(formatTime(data.resetsAt, true))} 重置` : '重置时间未公开'}
          <small>${esc(relativeTime(data.fetchedAt))}更新</small></div>
      </article>`;
    }).join('')}
  </section>`;
}

function billingState(report, type) {
  if (!report || report.status !== 'available') {
    const status = report?.status;
    return `<div class="billing-source unavailable">
      <span>${esc(type)}</span>
      <strong>${status === 'forbidden' ? '没有读取权限'
        : status === 'not_found' ? '当前账单范围无数据'
          : '暂时不可用'}</strong>
      <small>${status === 'forbidden'
        ? '此作用域需要 Billing 管理员权限'
        : status === 'not_found'
          ? '组织账户通常只出现在组织或企业账单'
          : '稍后重试或切换账单作用域'}</small>
    </div>`;
  }
  const totals = report.totals || {};
  return `<div class="billing-source">
    <span>${esc(type)}</span>
    <strong>${formatQuantity(totals.netQuantity)}</strong>
    <small>账单金额 ${formatAmount(totals.netAmount)} · ${report.itemCount || 0} 条记录</small>
  </div>`;
}

function renderBillingPanel() {
  if (store.selectedProvider === 'unified') return emptyState('请选择 GitHub Provider', '官方账单按账户和月份查询，不能跨 Provider 汇总。', '', true);
  if (providerState()?.kind !== 'github') return emptyState('官方账单不可用', '当前仅支持 GitHub 账户。', '', true);
  if (!selectedProviderAccount()) return emptyState('尚未连接 GitHub 账户', '连接账户后即可查询官方账单。', '', true);
  const context = store.billingContext;
  if (context?.key !== billingIdentity() || context.cache !== store.usageByRange || context.loading) {
    return '<p role="status">正在读取账单账户…</p>';
  }
  const scopes = store.billingScopes;
  if (!scopes && store.billingError) {
    return `<div class="account-panel-unavailable">
      <span class="account-panel-kicker">GITHUB BILLING</span>
      <h2>官方账单账户不可用</h2>
      <p>${esc(errorMessage(store.billingError))}</p>
      <button class="button secondary small" data-action="refresh-billing-scopes">重新读取账单账户</button>
    </div>`;
  }
  if (!scopes?.user?.login) return emptyState('账单账户不可用', 'GitHub 未返回个人账单账户，请刷新重试。', '', true);
  const scopeOptions = scopes ? [
    `<option value="user:${esc(scopes.user?.login || '')}" ${store.billingScope === 'user' ? 'selected' : ''}>个人 · ${esc(scopes.user?.login || '当前账户')}</option>`,
    ...(scopes.organizations || []).map(org =>
      `<option value="organization:${esc(org)}" ${store.billingScope === 'organization' && store.billingAccount === org ? 'selected' : ''}>组织 · ${esc(org)}</option>`),
  ].join('') : '<option>读取账单账户…</option>';
  const monthValue = `${store.billingYear}-${String(store.billingMonth).padStart(2, '0')}`;
  const latestMonth = new Date();
  const earliestMonth = new Date(latestMonth.getFullYear(), latestMonth.getMonth() - 23, 1);
  const minMonth = `${earliestMonth.getFullYear()}-${String(earliestMonth.getMonth() + 1).padStart(2, '0')}`;
  const maxMonth = `${latestMonth.getFullYear()}-${String(latestMonth.getMonth() + 1).padStart(2, '0')}`;
  const billing = store.billing;
  return `<div class="account-panel-billing">
    <div class="account-panel-heading">
      <div><span class="account-panel-kicker">GITHUB BILLING</span><h2>官方账单用量</h2></div>
      <span class="quota-source">公开 API</span>
    </div>
    <div class="billing-controls">
      <label><span>账单作用域</span><select id="billingScope">${scopeOptions}</select></label>
      <label><span>月份</span><input id="billingMonth" type="month" min="${minMonth}" max="${maxMonth}" value="${esc(monthValue)}"></label>
    </div>
    ${scopes.organizationsStatus === 'unavailable' ? '<p class="billing-note">无法读取组织列表，仅显示个人账单。</p>' : ''}
    ${store.billingLoading && !billing
      ? '<div class="billing-loading"><span class="skeleton skeleton-card"></span></div>'
      : store.billingError && !billing
        ? `<div class="billing-error"><strong>官方账单暂时不可用</strong><p>${esc(errorMessage(store.billingError))}</p><button class="button secondary small" data-action="refresh-billing">重试</button></div>`
        : billing
          ? `<div class="billing-grid">
              ${billingState(billing.aiCredits, 'AI credits')}
              ${billingState(billing.premiumRequests, 'Premium requests')}
            </div>
            <p class="billing-note">账单金额沿用 API 数值，不推断货币、倍率或剩余额度。</p>`
          : '<div class="billing-loading"><span class="skeleton skeleton-card"></span></div>'}
  </div>`;
}

function renderOverviewTrend(usage) {
  const models = [...new Set(usage?.byModel.map(item => item.model))].sort();
  const trend = store.trendModel ? usage?.modelTrend : usage;
  const pending = !trend || (store.trendModel && trend.model !== store.trendModel);
  return `<section class="panel home-section overview-trend">
    <header class="panel-header"><h2>近 24 小时 Token 趋势</h2>
      <select id="trendModel" aria-label="按模型筛选趋势">
        <option value="">全部模型</option>
        ${models.map(id => `<option value="${esc(id)}" ${id === store.trendModel ? 'selected' : ''}>${esc(id)}</option>`).join('')}
      </select>
    </header>
    <div class="panel-body" aria-live="polite">${store.usageError ? '用量读取失败，请刷新重试。' : pending ? '正在读取用量…' : `
      <div class="trend-rate" title="按已上报缓存读取量的请求加权计算">缓存命中率 <strong>${formatPercent(trend.cacheHitRate, 1)}</strong>
        ${trend.cacheHitRate == null ? '<small>暂无缓存样本</small>' : ''}
        <button class="panel-link" data-view-target="usage">用量与配额 ${icon('arrow')}</button>
      </div>${renderUsageTimeline(trend, true)}`}</div>
  </section>`;
}

function renderUsageModels(summary) {
  return renderUsageModelsTable(summary, { providerName });
}

function renderUsage() {
  const key = `${store.selectedProvider === 'unified' ? 'all' : store.selectedProvider}:${selectedProviderAccount() || 'default'}:${store.usageRange}`;
  const current = store.usageRequest?.key === key && store.usageRequest.cache === store.usageByRange;
  const summary = current && store.usageByRange[key];
  const notice = summary && formatHistoryNotice(summary.historyWindow, Date.parse(summary.since));
  const tab = store.usageTab;
  const accountOptions = ['quota', 'history'].includes(tab) ? '' : accountModelOptions();
  const tabs = [['gateway', '网关用量'], ['history', '长期趋势'], ['quota', '账户额度'], ['billing', '官方账单']].map(([id, label]) =>
    `<button data-action="usage-tab" data-tab="${id}" aria-pressed="${tab === id}">${label}</button>`).join('');
  const ranges = ['1h', '24h', '7d', '30d'].map(range =>
    `<button class="segment ${store.usageRange === range ? 'active' : ''}" data-action="usage-range" data-range="${range}">${esc(rangeLabel(range))}</button>`).join('');
  const header = `${pageHeader(VIEW_META.usage, `
    <select class="header-select" id="usageProviderSelect" aria-label="Provider">${
      `<option value="unified" ${store.selectedProvider === 'unified' ? 'selected' : ''}>全部 Provider</option>`
    }${store.snapshot.providers.map(item =>
      `<option value="${esc(item.id)}" ${item.id === store.selectedProvider ? 'selected' : ''} ${item.supported ? '' : 'disabled'}>${esc(item.shortName || item.name)}</option>`).join('')}</select>
    ${accountOptions ? `<select class="header-select" id="providerAccountSelect" aria-label="Provider 账户">${accountOptions}</select>` : ''}
    <button class="button" data-action="refresh-usage">${icon('refresh')}刷新</button>
  `)}
  <div class="usage-workspace"><nav aria-label="用量来源">${tabs}</nav>`;
  if (tab === 'history') {
    return `${header}${renderUsageHistoryPanel({
      history: store.usageHistory,
      loading: store.usageHistoryLoading,
      error: store.usageHistoryError ? errorMessage(store.usageHistoryError) : null,
    })}</div>`;
  }
  if (tab !== 'gateway') {
    const panel = store.githubAccountsLoading ? '<p role="status">正在读取账户…</p>'
      : tab === 'quota' ? renderQuotaPanel() : renderBillingPanel();
    return `${header}${panel}</div>`;
  }
  return `${header}
  <section class="usage-local-section">
    <header class="usage-section-heading">
      <div><h2>本机实际消耗</h2><p>仅统计经过当前网关的请求。</p></div>
      <div class="segmented">${ranges}</div>
    </header>
    ${!current || store.usageLoading ? '<div class="usage-loading"><span class="skeleton skeleton-panel"></span></div>'
      : store.usageError ? `<div class="callout error">${icon('alert')}<span>网关用量读取失败：${esc(errorMessage(store.usageError))}</span><button class="button secondary small" data-action="refresh-usage">重试</button></div>`
        : summary ? `
          <div class="usage-metrics">
            ${overviewMetric('总 Token', formatTokens(summary.totalTokens), `${formatTokens(summary.inputTokens)} input · ${formatTokens(summary.outputTokens)} output`)}
            ${overviewMetric('缓存读取', formatTokens(summary.cachedTokens), summary.cacheHitRate === null ? '暂无可计算样本' : `${formatPercent(summary.cacheHitRate, 1)} 命中率`)}
            ${overviewMetric('请求', String(summary.totalRequests), `${summary.successfulRequests} 成功 · ${summary.failedRequests} 失败`)}
            ${overviewMetric('覆盖率', summary.coveragePercent === null ? '—' : formatPercent(summary.coveragePercent, 1), `${summary.measuredRequests} / ${summary.successfulRequests} 个成功请求有 usage`)}
          </div>
          ${summary.unknownUsageRequests ? `<div class="usage-coverage-note">${icon('info')}<span>${summary.unknownUsageRequests} 个成功请求没有报告 usage，不参与 Token 与缓存汇总。</span></div>` : ''}
          ${summary.unattributedRequests ? `<div class="usage-coverage-note">${icon('info')}<span>${summary.unattributedRequests} 个请求在解析模型 ID 前已终止，已计入总请求但不归入单个模型。</span></div>` : ''}
          ${notice ? `<div class="callout warning">${icon('alert')}<span>${esc(notice)}</span></div>` : ''}
          <div class="usage-analytics-grid">
            <section class="usage-chart-panel">
              <header class="section-header"><div><h2>Token 趋势</h2><p>${esc(rangeLabel(summary.range))} · 按终态请求聚合</p></div></header>
              ${renderUsageTimeline(summary)}
            </section>
            <section class="usage-snapshot-panel">
              <header class="section-header"><div><h2>运行摘要</h2><p>只统计成功完成的请求</p></div></header>
              <dl>
                <div><dt>Cache write</dt><dd>${formatTokens(summary.cacheWriteTokens)}</dd></div>
                <div><dt>Reasoning</dt><dd>${formatTokens(summary.reasoningTokens)}</dd></div>
                <div><dt>首 Token P95</dt><dd>${formatDuration(summary.firstTokenP95Ms)}</dd></div>
                <div><dt>总延迟 P95</dt><dd>${formatDuration(summary.p95LatencyMs)}</dd></div>
                <div><dt>Output 吞吐</dt><dd>${Number.isFinite(summary.averageOutputTokensPerSecond) ? `${summary.averageOutputTokensPerSecond.toFixed(1)} tok/s` : '—'}</dd></div>
              </dl>
              <p class="usage-throughput-note">流式按首 Token 后耗时；非流式按总耗时估算。</p>
            </section>
          </div>
          <section class="usage-models-panel">
            <header class="section-header"><div><h2>模型消耗</h2><p>按供应商与精确模型 ID 汇总</p></div></header>
            ${renderUsageModels(summary)}
          </section>`
        : '暂无网关用量数据'}
  </section></div>`;
}

function logRows() {
  return filterLogRows(store.logs, {
    search: store.diagnosticSearch,
    outcome: store.diagnosticOutcome,
    providerFilter: store.diagnosticProvider,
    actionFilter: store.diagnosticAction,
    providerName,
  });
}

function renderDiagnostics() {
  const choices = new Map([['all', '全部账户']]);
  for (const provider of store.snapshot.providers) {
    choices.set(provider.id, providerName(provider.id));
    for (const account of provider.accounts) {
      const name = accountValue(account);
      choices.set(`${provider.id}/${name}`, `${providerName(provider.id)} / ${account.label || name}`);
    }
  }
  for (const record of store.logs || []) {
    if (!record.provider) continue;
    const key = [record.provider, logAccount(record)].filter(Boolean).join('/');
    if (!choices.has(key)) choices.set(key, key);
  }
  const select = (id, label, values) => `<select id="${id}" aria-label="${label}">${[...values].map(([key, text]) =>
    `<option value="${esc(key)}" ${store[id] === key ? 'selected' : ''}>${esc(text)}</option>`).join('')}</select>`;
  return `${pageHeader(VIEW_META.diagnostics, `
    <button class="button secondary" data-action="copy-log-summary" ${store.logsError ? 'disabled' : ''}>${icon('copy')}复制摘要</button>
    <button class="button secondary" data-action="refresh-logs">${icon('refresh')}刷新日志</button>`)}
    <section class="panel">
      <div class="log-filters">
        ${select('diagnosticOutcome', '结果', [['issues', '需要关注'], ['all', '全部结果'],
          ...['success', 'failure', 'partial', 'timeout', 'cancelled'].map(key => [key, outcomeLabel(key)])])}
        ${select('diagnosticProvider', '供应商或账户', choices)}
        ${select('diagnosticAction', '协议或操作', [['all', '全部操作'],
          ...[...GATEWAY_WIRES, 'tokens', 'models', 'model', 'health'].map(key => [key, actionLabel(key)])])}
        <input id="diagnosticSearch" type="search" placeholder="模型、请求 ID 或错误码" aria-label="搜索诊断" value="${esc(store.diagnosticSearch)}">
      </div>
      <div id="diagnosticTableRegion">${renderDiagnosticTable()}</div>
    </section>`;
}

function requestTable(records, recent = false) {
  return `<div class="request-list">${records.map((record, index) => `
    <button class="request-row" data-action="${recent ? 'open-log-index' : 'open-diagnostic'}"
      data-record-id="${esc(record.id)}" data-record="${index}">
      <time title="${esc(formatTime(record.timestamp, true))}">${esc(formatTime(record.timestamp))}</time>
      <span>${esc(record.provider ? providerName(record.provider) : '网关')}<small>${esc(logAccount(record))}</small></span>
      <span>${esc(record.model || actionLabel(record.action))}<small>${record.requestSource === 'admin' ? '控制台' : record.requestSource === 'client' ? '客户端' : '历史记录'}${record.model ? ` · ${esc(actionLabel(record.action))}` : ''}</small></span>
      <span>${statusBadge(record.outcome)} ${esc(record.status || '—')}</span>
      <span>${formatDuration(record.durationMs)}</span>
      ${record.code ? `<small class="log-error">${esc(ERROR_LABELS[record.code] || record.code)}</small>` : ''}
    </button>`).join('')}</div>`;
}

function renderDiagnosticTable() {
  if (store.logsError) return emptyState('日志读取失败', errorMessage(store.logsError),
    '<button class="button secondary" data-action="refresh-logs">重试</button>', true);
  if (!store.logs) return '<div class="loading-shell">正在读取请求…</div>';
  const rows = logRows();
  return rows.length ? requestTable(rows) : emptyState(store.logs.length ? '没有匹配的记录' : '暂无请求',
    store.logs.length ? '调整账户、操作或结果筛选。' : '发起请求后，记录会显示在这里。', '', true);
}

async function ensureLogs(force = false, automatic = false) {
  if (store.logsLoading || (!force && store.logs && !store.logsError)) return;
  store.logsLoading = true;
  try {
    const result = await api('/admin/api/logs?limit=250');
    if (automatic && pauseRefresh()) return;
    store.logs = result.data;
    store.logsError = null;
  } catch (error) {
    store.logsError = error;
  } finally {
    store.logsLoading = false;
  }
  if (store.view === 'diagnostics') renderCurrent();
}

async function refreshStartup() {
  if (store.changingStartup) return;
  const seq = ++store.startupSeq;
  try {
    const result = await api('/admin/api/service/startup', { signal: AbortSignal.timeout(50_000) });
    if (seq !== store.startupSeq) return;
    if (result.status !== store.startup?.status) store.startupMessage = '';
    store.startup = result;
  } catch (error) {
    if (seq !== store.startupSeq) return;
    store.startup = { status: 'unknown', issue: error.code || 'STARTUP_INSPECTION_FAILED' };
    store.startupMessage = '';
  }
  if (store.view === 'settings') renderCurrent();
}

async function changeStartup() {
  if (!store.startup?.canChange || store.changingStartup || !elements.offline.hidden) return;
  const enabled = store.startup.status !== 'enabled';
  store.startupSeq++;
  store.changingStartup = true;
  store.startupMessage = '请在本机系统弹窗中确认。30 秒内未确认将自动取消。';
  renderCurrent();
  try {
    const result = await post('/admin/api/service/startup', { enabled, confirm: true });
    store.startup = { ...store.startup, status: result.enabled ? 'enabled' : 'disabled' };
    store.startupMessage = `已${result.enabled ? '开启' : '关闭'}登录时自动启动，当前服务不受影响。`;
  } catch (error) {
    store.startupMessage = errorMessage(error);
  } finally {
    store.changingStartup = false;
    if (store.view === 'settings') renderCurrent();
    void refreshStartup();
  }
}

async function openStateDirectory(button) {
  button.disabled = true;
  try { await post('/admin/api/system/open-directory', { confirm: true }); }
  catch (error) { showToast('无法打开数据目录', errorMessage(error), true); }
  finally { button.disabled = false; }
}

function renderServicePanel({ gateway, storage }) {
  const { startup, changingStartup, startupMessage } = store;
  const enabled = startup?.status === 'enabled';
  const hint = !startup ? '正在核对系统设置…'
    : startup.issue ? ERROR_LABELS[startup.issue] || '无法核对登录启动项，请检查服务安装后重新检测。'
      : startup.status === 'unsupported' ? '当前系统不提供登录启动管理。' : '仅影响下次登录，不会中断当前服务。';
  const control = startup?.canChange ? `
    <button class="startup-switch" id="loginStartup" data-action="change-startup" role="switch"
      aria-label="登录时自动启动" aria-describedby="startupHint" aria-checked="${enabled}" aria-disabled="${changingStartup}">
      ${enabled ? '已开启' : '已关闭'}<span aria-hidden="true"></span>
    </button>` : startup ? statusBadge(startup.status) : '';
  const mechanism = gateway.platform === 'win32' ? 'Windows 任务计划程序' : 'macOS LaunchAgent';
  const detail = (title, value) => `<div><dt>${title}</dt><dd class="mono">${esc(value)}</dd></div>`;
  return `<section class="panel service-panel" aria-labelledby="serviceHeading">
    <header class="panel-header compact">
      <div class="panel-title"><h2 id="serviceHeading">后台服务</h2><p>${esc(storage.serviceName)}</p></div>
      ${statusBadge(gateway.status)}
    </header>
    <dl class="setting-list">
      <div class="setting-row"><dt>登录时自动启动<small id="startupHint">${esc(hint)}</small></dt><dd>${control}</dd></div>
      ${settingRow('数据目录', '存放配置、密钥与用量记录', storage.canOpenDirectory
        ? '<button class="button secondary small" data-action="open-state-directory">打开目录</button>'
        : '<span>路径见高级信息</span>')}
    </dl>
    <div class="startup-feedback" role="status">${esc(startupMessage)}${
      startup?.status === 'unknown' ? '<button class="panel-link" data-action="refresh-startup">重新检测</button>' : ''}</div>
    <details id="serviceDetails">
      <summary id="serviceDetailsLabel">高级信息</summary>
      <dl>
        ${storage.startupName ? detail('启动方式', mechanism) + detail(gateway.platform === 'win32' ? '任务名称' : '服务标识', storage.startupName) : ''}
        ${detail('服务端口', new URL(gateway.url).port)}
        ${detail('数据目录', storage.stateDirectory)}
        ${detail('运行目录', storage.runtimeDirectory)}
      </dl>
    </details>
  </section>`;
}

function renderRemotePanel(snapshot) {
  const remote = snapshot.remote;
  if (!remote) return '';
  const modeLabel = remote.mode === 'public' ? '公网' : remote.mode === 'lan' ? '局域网' : '仅本机';
  const statusLabel = remote.listening
    ? `运行中（${remote.protocol === 'https' ? 'HTTPS' : 'HTTP 反代入口'} · ${remote.listenUrl}）`
    : remote.error ? `未启动 · ${errorMessage({ code: remote.error })}` : '未开启';
  const keys = remote.keys || [];
  const keyRows = keys.length
    ? `<div class="remote-keys-list" style="margin-top:12px">${keys.map(k => `<div class="setting-row" style="padding:8px 0">
        <dt><strong>${esc(k.name)}</strong><small class="mono">${esc(k.id)} · ${esc(k.keyPreview)} · ${esc(k.status)} · 今日 ${k.quotaUsage?.dayCount ?? 0}${k.dailyLimit ? `/${k.dailyLimit}` : ''}</small></dt>
        <dd>${k.status === 'active' ? `<button class="button secondary small" data-action="revoke-remote-key" data-key-id="${esc(k.id)}">撤销</button>` : '<span class="muted">已停用</span>'}</dd>
      </div>`).join('')}</div>`
    : '<p class="field-note" style="margin-top:8px">尚未生成远程 API Key。一期仅支持在服务器本机 CLI 生成（<code>rockfox-camp remote key-create --name ...</code>），网页不回传明文密钥。</p>';
  return `<div class="panel">
    <header class="panel-header"><div class="panel-title"><h2>远程访问</h2><p>允许其他设备通过 HTTPS 调用已发布模型；管理后台始终仅限本机</p></div>${
      remote.enabled ? '<button class="button secondary small" data-action="disable-remote-access">关闭共享</button>' : ''}</header>
    <dl class="setting-list">
      ${settingRow('访问范围', '默认仅本机，不自动开启', `<strong>${esc(modeLabel)}</strong>`)}
      ${settingRow('监听状态', '独立推理入口，不含管理接口', `<strong class="mono">${esc(statusLabel)}</strong>`)}
      ${settingRow('公开地址', '客户端配置的 HTTPS 地址', `<strong class="mono">${esc(remote.publicUrl || '未配置')}</strong>`)}
      ${settingRow('已发布模型 / 远程并发', '按公开模型 ID 隔离内部账户', `<strong>${remote.publishedModels?.length || 0} 个 · ${remote.active} / ${remote.maxConcurrent}</strong>`)}
    </dl>
    <div class="panel-body" style="padding-top:0">${keyRows}</div>
  </div>`;
}

function renderSettings() {
  const { gateway, limits, storage, providers } = store.snapshot;
  const connected = providers.filter(provider => provider.supported).length;
  const ps = value => `'${value.replaceAll("'", "''")}'`;
  const cli = gateway.platform === 'win32' && storage.cliPath
    ? `${storage.windowsStateDirectory ? `$env:ROCKFOX_CAMP_HOME = ${ps(storage.windowsStateDirectory)}\n` : ''}& ${ps(storage.nodePath)} ${ps(storage.cliPath)}`
    : 'node cli.mjs';
  const startCommand = `${cli} serve --port ${new URL(gateway.url).port}`;
  const healthCommand = `${cli} models --provider unified --port ${new URL(gateway.url).port}`;
  return `${pageHeader(VIEW_META.settings)}
  <section class="settings-grid">
    <div class="stack">
      ${renderServicePanel(store.snapshot)}
      ${renderRemotePanel(store.snapshot)}
      <div class="panel">
        <header class="panel-header"><div class="panel-title"><h2>运行时</h2><p>值来自当前 Node 进程</p></div></header>
        <dl class="setting-list">
          ${settingRow('网关地址', '推理与健康 API 的回环地址', `<strong class="mono">${esc(gateway.url)}</strong>`)}
          ${settingRow('管理控制台', '仅同源 HttpOnly 会话可访问', `<strong class="mono">${esc(gateway.adminUrl)}</strong>`)}
          ${settingRow('Node 版本', '网关实际运行时', `<strong class="mono">${esc(gateway.node)}</strong>`)}
          ${settingRow('进程状态', '活跃并发 / 最大并发', `<strong>${store.snapshot.metrics.active} / ${limits.maximumConcurrent}</strong>`)}
          ${settingRow('支持的供应商', '根据当前平台筛选', `<strong>${connected} / ${providers.length}</strong>`)}
          ${settingRow('请求限制', '总超时与单次请求体', `<strong>${formatDuration(limits.timeoutMs)} · ${formatBytes(limits.maximumRequestBytes)}</strong>`)}
        </dl>
      </div>
    </div>
    <div class="stack">
      ${gateway.development ? '' : `<details class="panel system-commands" id="systemCommands">
        <summary id="systemCommandsLabel">启动与诊断命令</summary>
        <div class="panel-body">
          <p class="drawer-section-title">启动前台进程</p>
          ${gateway.platform === 'win32' ? '<p>在 PowerShell 中运行。仅在同一端口没有网关实例运行时启动。</p>' : ''}
          ${codeBlock(startCommand)}
          <p class="drawer-section-title" style="margin-top:18px">鉴权模型目录检查</p>
          ${codeBlock(healthCommand)}
        </div>
      </details>`}
      <div class="panel">
        <header class="panel-header compact"><div class="panel-title"><h2>安全边界</h2></div></header>
        <div class="panel-body">
          <div class="security-list">
            ${securityItem('shield', '回环监听', '管理与推理接口只接受 127.0.0.1。')}
            ${securityItem('link', '同源管理请求', 'Admin API 拒绝跨站 Origin，并要求管理会话。')}
            ${securityItem('file', '脱敏终态日志', '只保留可见 Provider/账户名和统计元数据，不包含 Prompt、响应、图片、Token 或 Broker 绑定 ID。')}
            ${securityItem('check', '故障保守处理', '审计写入失败会停止新请求准入，不伪造成功。')}
          </div>
        </div>
      </div>
    </div>
  </section>`;
}

function settingRow(title, description, value) {
  return `<div class="setting-row"><dt>${esc(title)}<small>${esc(description)}</small></dt><dd>${value}</dd></div>`;
}

function securityItem(iconName, title, text) {
  return `<div class="security-item">
    <span class="security-icon">${icon(iconName)}</span>
    <span class="security-copy"><strong>${esc(title)}</strong><small>${esc(text)}</small></span>
  </div>`;
}

function openDrawer({ eyebrow = '操作', title, body, footer = '' }) {
  if (elements.drawerLayer.hidden) drawerReturnFocus = document.activeElement;
  elements.drawerBody.before(elements.offline);
  elements.drawerBody.onchange = null;
  elements.drawerBody.onkeydown = null;
  elements.drawerBody.scrollTop = 0;
  elements.drawerEyebrow.textContent = eyebrow;
  elements.drawerTitle.textContent = title;
  elements.drawerBody.innerHTML = body;
  elements.drawerFooter.innerHTML = footer;
  elements.drawerLayer.hidden = false;
  document.body.style.overflow = 'hidden';
  requestAnimationFrame(() => {
    if (!elements.drawerLayer.hidden && !elements.drawerLayer.contains(document.activeElement)) {
      elements.drawerClose.focus({ preventScroll: true });
    }
  });
}

function safeLoginVerificationUrl(value, expectedHost) {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password
      || (expectedHost && parsed.hostname !== expectedHost)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function openGithubLoginDrawer() {
  openProviderLoginDrawer(store.selectedProvider || 'github-personal');
}

function openProviderLoginDrawer(provider, account, resume) {
  clearTimeout(store.loginSession?.timer);
  const info = providerState(provider);
  if (provider === 'zhipu') {
    openDrawer(zhipuKeyDrawer(info, account));
    const form = elements.drawerBody.querySelector('form');
    const input = form.querySelector('input');
    const errorText = form.querySelector('[data-key-error]');
    const save = elements.drawerFooter.querySelector('[type="submit"]');
    input.focus();
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (save.disabled) return;
      save.disabled = true;
      input.disabled = true;
      errorText.hidden = true;
      let result;
      try {
        result = await post('/admin/api/providers/accounts/login', {
          provider, account, confirm: true, apiKey: input.value,
        });
      } catch (error) {
        if (!elements.drawerBody.contains(form)) return showToast('密钥保存失败', errorMessage(error), true);
        errorText.textContent = errorMessage(error);
        errorText.hidden = false;
        save.disabled = false;
        input.disabled = false;
        input.focus();
        return;
      }
      input.value = '';
      resetAccountData();
      await ensureModels(provider, true, result.updatedAccount || result.addedAccounts[0]);
      if (!elements.drawerBody.contains(form)) return;
      closeDrawer();
      showToast('智谱密钥已保存', '尚未验证推理。可在账户的「更多」中查看接入说明。');
      if (resume && store.view === 'clients') await resume();
    });
    return;
  }
  const broker = info?.kind === 'm365';
  const isUpdate = Boolean(account);
  const title = isUpdate ? `更新认证 · ${providerName(provider)}` : `添加 ${providerName(provider)} 账户`;
  if (info?.kind === 'api-key') {
    openDrawer({ eyebrow: info.host, title, ...apiKeyLoginForm(info.loginUrl, account) });
    const root = elements.drawerBody.querySelector('#apiKeyLogin');
    const input = root.querySelector('input');
    const submit = elements.drawerFooter.querySelector('[type="submit"]');
    const alert = root.querySelector('[role="alert"]');
    input.focus();
    root.onsubmit = event => {
      event.preventDefault();
      if (submit.disabled) return;
      const apiKey = input.value.trim();
      input.value = '';
      input.disabled = submit.disabled = true;
      submit.textContent = '正在验证…';
      alert.hidden = true;
      store.loginSession = {
        provider, account, resume, root, revision: 0,
        retry(message) {
          input.disabled = submit.disabled = false;
          submit.textContent = '验证并保存';
          alert.textContent = message;
          alert.hidden = false;
          input.focus();
        },
      };
      void requestLoginFlow(store.loginSession, 'POST', apiKey);
    };
    return;
  }
  openDrawer({
    eyebrow: info?.host || 'Microsoft Native Broker',
    title,
    body: `<section class="device-login">
      ${isUpdate ? `<strong>目标账户：${esc(account)}</strong>` : ''}
      <p role="status">${icon('clock')}${broker ? '正在启动 Windows Broker 登录窗口…' : '正在发起设备授权并获取一次性代码…'}</p>
    </section>`,
    footer: '<button class="button secondary" data-action="cancel-github-login">取消</button>',
  });
  store.loginSession = {
    resume,
    provider,
    account: account || null,
    broker,
    revision: 0,
    root: elements.drawerBody.firstElementChild,
  };
  requestLoginFlow(store.loginSession, 'POST');
}

function openRemoveAccountDrawer(provider, account) {
  const info = providerState(provider);
  const isM365 = info?.kind === 'm365';
  openDrawer({
    eyebrow: info?.host || providerName(provider),
    title: '删除账户',
    body: `<div class="callout warning">${icon('alert')}<span>${info?.kind === 'api-key'
      ? (provider === 'zhipu'
        ? '仅删除 Camp 保存的智谱密钥及目录缓存，不撤销智谱平台上的密钥。删除默认账户后不会自动切换到其他密钥。'
        : '将从本机系统凭据库删除此 API Key，并移除账户和目录缓存。不会在 Agnes 平台撤销密钥。')
      : isM365 ? '将从本机网关移除该 Microsoft 365 账户绑定及目录缓存。'
      : `将执行本机 <code>gh auth logout</code> 移除 ${esc(info?.host || '')} 上的账户 <strong>${esc(account)}</strong> 凭据，并清除其默认映射与模型目录缓存。不会撤销 GitHub 远端其他设备，也不会影响其他已添加账户。`}</span></div>
      <section class="drawer-section" style="margin-top:16px">
        <dl class="key-value-list">
          ${logDetailRow('供应商', providerName(provider))}
          ${logDetailRow('账户', account)}
          ${info?.host ? logDetailRow('主机', info.host) : ''}
        </dl>
      </section>`,
    footer: `<button class="button secondary" data-action="close-drawer">取消</button>
      <button class="button danger" data-action="confirm-remove-account" data-provider="${esc(provider)}" data-account="${esc(account)}">确认删除账户</button>`,
  });
}

async function submitRemoveAccount(provider, account) {
  const button = elements.drawerFooter.querySelector('[data-action="confirm-remove-account"]');
  if (button) {
    button.disabled = true;
    button.classList.add('loading');
    button.innerHTML = `${icon('refresh')}删除中`;
  }
  try {
    await post('/admin/api/providers/accounts/remove', { provider, account, confirm: true });
    for (const key of Object.keys(store.models)) {
      if (key === 'unified' || key === provider || key.startsWith(`${provider}:`)) {
        delete store.models[key];
        delete store.modelCatalogs[key];
      }
    }
    if (store.selectedAccounts[provider] === account) {
      delete store.selectedAccounts[provider];
    }
    resetAccountData();
    closeDrawer();
    await loadGithubAccounts(true);
    await loadState({ silent: true });
    showToast('账户已删除', `${providerName(provider)} / ${account}`);
  } catch (error) {
    showToast('删除账户失败', errorMessage(error), true);
    if (button) {
      button.disabled = false;
      button.classList.remove('loading');
      button.textContent = '确认删除账户';
    }
  }
}

function ownsLoginDrawer(session) {
  return session && store.loginSession === session && !elements.drawerLayer.hidden
    && elements.drawerBody.contains(session.root);
}

async function requestLoginFlow(session, method, apiKey) {
  if (!ownsLoginDrawer(session)) return;
  clearTimeout(session.timer);
  const request = ++session.revision;
  const { provider, account, broker, root } = session;
  const path = '/admin/api/providers/accounts/login';
  let flow;
  try {
    flow = method === 'POST'
      ? await post(path, { provider, ...(account ? { account } : {}), apiKey, confirm: true })
      : await api(`${path}?${new URLSearchParams({ provider })}`, { method });
  } catch (error) {
    if (!ownsLoginDrawer(session) || request !== session.revision) return;
    if (method === 'DELETE') {
      showToast('无法取消登录', errorMessage(error), true);
      return requestLoginFlow(session, 'GET');
    }
    flow = { status: 'failed', error: errorMessage(error) };
  }
  if (!ownsLoginDrawer(session) || request !== session.revision) return;
  if (session.flow?.id && flow.id && session.flow.id !== flow.id) {
    flow = { status: 'failed', error: '登录请求已被替换，请重新开始。' };
  }
  if (flow.status === 'complete' || flow.status === 'cancelled') {
    store.loginSession = null;
    closeDrawer();
    if (flow.status === 'complete') {
      const updatedTitle = account ? `${providerName(provider)} 认证已更新` : `${providerName(provider)} 账户已连接`;
      showToast(updatedTitle, account || flow.addedAccounts?.join('、') || '授权完成。');
      const seq = store.drawerSeq;
      if (flow.mode === 'api-key') resetAccountData();
      await loadGithubAccounts(true);
      if (flow.mode !== 'api-key') {
        if (account) await ensureModels(provider, true, account);
        else await loadState({ silent: true });
      }
      if (session.resume && store.view === 'clients' && store.drawerSeq === seq) await session.resume();
    }
    return;
  }
  if (!['starting', 'waiting'].includes(flow.status)) {
    store.loginSession = null;
    const message = ERROR_LABELS[flow.error] || flow.error || '登录已失效';
    if (session.retry) return session.retry(message);
    root.innerHTML = `<p role="alert">登录未完成：${esc(message)}</p>`;
    elements.drawerFooter.innerHTML = '<button class="button" data-action="close-drawer">关闭</button>';
    return;
  }
  const url = !broker && safeLoginVerificationUrl(flow.verificationUrl, providerState(provider)?.host);
  if (flow.code && !flow.codeCopied && flow.codeCopyAttempted && !session.clientCopyAttempted) {
    session.clientCopyAttempted = true;
    void copyTextValue(flow.code).then(copied => {
      if (copied && ownsLoginDrawer(session)) {
        session.clientCopied = true;
        const hint = root.querySelector('.device-code-hint');
        if (hint) hint.textContent = '一次性代码已自动复制到剪贴板，在验证页直接粘贴即可';
      }
    });
  }
  const copied = flow.codeCopied === true || session.clientCopied === true;
  if (!session.flow
    || session.flow.code !== flow.code
    || session.flow.verificationUrl !== flow.verificationUrl
    || session.flow.codeCopied !== flow.codeCopied) {
    root.innerHTML = broker
      ? '<p role="status">正在等待 Windows Broker 授权，完成后将自动刷新账户。</p>'
      : `${account ? `<strong>请在验证页选择账户 ${esc(account)}</strong>` : ''}
        ${flow.code ? `<span class="device-code-hint">${copied ? '一次性代码已自动复制到剪贴板，在验证页直接粘贴即可' : '在验证页输入一次性代码'}</span>
          <code>${esc(flow.code)}</code>
          <span>${esc(url || '正在等待验证地址…')}</span>
          <div><button class="button" data-action="copy-login-code">${icon('copy')}${copied ? '重新复制代码' : '复制代码'}</button>
          ${url ? `<a class="button secondary" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${icon('external')}打开验证页</a>` : ''}</div>` : ''}
        <p role="status">${icon('clock')}${flow.code ? '等待授权，完成后将自动刷新账户。' : '正在获取一次性代码…'}</p>`;
  }
  if (!session.flow) {
    elements.drawerFooter.innerHTML = '<button class="button secondary" data-action="cancel-github-login">取消登录</button>';
  }
  session.flow = flow;
  const pollMs = !broker && (!flow.code || (!flow.codeCopied && !flow.codeCopyAttempted)) ? 400 : 1500;
  session.timer = setTimeout(() => requestLoginFlow(session, 'GET'), pollMs);
}

async function copyGithubLoginCode() {
  const code = store.loginSession?.flow?.code;
  if (!code) return;
  const copied = await copyTextValue(code);
  showToast(
    copied ? '一次性代码已复制' : '无法复制',
    copied ? '可直接粘贴到登录页。' : '请手动复制页面上的一次性代码。',
    !copied,
  );
}

function closeDrawer() {
  store.drawerSeq++;
  clientHub.stop();
  elements.drawerBody.onkeydown = null;
  elements.drawerBody.onchange = null;
  const activeLogin = store.loginSession;
  clearTimeout(activeLogin?.timer);
  store.loginSession = null;
  if (activeLogin && ['starting', 'waiting'].includes(activeLogin.flow?.status || 'starting')) {
    void api(`/admin/api/providers/accounts/login?${new URLSearchParams({ provider: activeLogin.provider })}`, {
      method: 'DELETE',
    }).catch(() => {});
  }
  elements.drawerLayer.hidden = true;
  elements.page.before(elements.offline);
  elements.drawerBody.innerHTML = '';
  elements.drawerFooter.innerHTML = '';
  document.body.style.overflow = '';
  if (drawerReturnFocus?.isConnected && typeof drawerReturnFocus.focus === 'function') {
    drawerReturnFocus.focus();
  } else {
    const replacement = store.view === 'clients' && drawerReturnFocus?.dataset?.action === 'hub-catalog'
      ? document.querySelector('[data-action="hub-catalog"]') : null;
    (replacement || elements.page)?.focus?.();
  }
  drawerReturnFocus = null;
}

async function openSmokeDrawer(options = {}) {
  const provider = options.provider && (
    options.provider === 'unified'
      || store.snapshot.providers.find(item => item.id === options.provider)?.supported
  ) ? options.provider
    : store.selectedProvider;
  const providerRows = smokeProviders();
  const seq = ++store.drawerSeq;
  openDrawer({
    eyebrow: '真实推理验证',
    title: '运行合成测试',
    body: `<div class="callout">${icon('info')}<span>测试只发送固定文本 “Reply with exactly OK.”，不会使用历史 Prompt，也不会保存响应正文。</span></div>
      <div class="loading-shell" style="padding-top:20px"><div class="skeleton skeleton-card"></div></div>`,
    footer: '',
  });
  const account = options.account !== undefined
    ? options.account
    : (provider === 'unified' ? '' : selectedProviderAccount(provider));
  const models = await ensureModels(provider, false, account || undefined);
  if (store.drawerSeq !== seq || elements.drawerLayer.hidden) return;
  if (!models) {
    elements.drawerBody.innerHTML = emptyState('无法读取模型目录', '先验证供应商登录与实时目录，再运行推理测试。', '', true);
    elements.drawerFooter.innerHTML = '<button class="button" data-action="close-drawer">关闭</button>';
    return;
  }
  renderSmokeForm(provider, options.model, providerRows, account);
}

function renderSmokeForm(provider, selectedModel, providerRows = smokeProviders(), account = selectedProviderAccount(provider)) {
  const { body, footer } = smokeFormParts({
    provider, selectedModel, providerRows, account, accountValue,
    catalog: store.models[modelCacheKey(provider, account || undefined)] || [],
    providerAccounts: provider === 'unified' ? [] : (providerAccountState(provider).accounts || []),
  });
  elements.drawerBody.innerHTML = body;
  elements.drawerFooter.innerHTML = footer;
}

async function submitSmoke() {
  const provider = document.querySelector('#smokeProvider')?.value;
  const providerAccount = document.querySelector('#smokeAccount')?.value
    || document.querySelector('#smokeProvider')?.dataset.account || '';
  const model = document.querySelector('#smokeModel')?.value;
  const wire = document.querySelector('#smokeWire')?.value;
  if (!provider || !model || !wire) return;
  const selected = store.models[modelCacheKey(provider, providerAccount || undefined)]?.find(item => item.id === model);
  const seq = ++store.drawerSeq;
  const button = elements.drawerFooter.querySelector('[data-action="submit-smoke"]');
  button.disabled = true;
  button.classList.add('loading');
  button.innerHTML = `${icon('refresh')}测试中`;
  elements.drawerBody.innerHTML = `<div class="test-steps">
    ${testStep('实时目录', '读取并校验精确模型 ID', 'success')}
    ${testStep('原生请求', '发送合成输入并等待终态', 'running')}
    ${testStep('结果判定', '确认响应正文与完成标识', '')}
  </div>`;
  try {
    const result = await post('/admin/api/smoke', {
      provider, model, wire, confirm: true,
      ...(providerAccount ? { providerAccount } : {}),
    });
    if (store.drawerSeq !== seq || elements.drawerLayer.hidden) return;
    await loadState({ silent: true });
    if (store.drawerSeq !== seq || elements.drawerLayer.hidden) return;
    void loadGatewayUsage('24h', true);
    if (store.usageRange !== '24h') void loadGatewayUsage(store.usageRange, true);
    void loadQuota(true);
    const canCodex = wire === 'responses';
    const canClaude = wire === 'messages' && supportsClaudeMessages(selected);
    const targetAttrs = `data-provider="${esc(result.provider)}" data-account="${esc(result.providerAccount || providerAccount)}" data-model="${esc(result.model)}"`;
    elements.drawerBody.innerHTML = `<div class="test-steps">
      ${testStep('实时目录', '已找到所选模型', 'success')}
      ${testStep('原生请求', '请求已完成', 'success')}
      ${testStep('结果判定', '已收到该协议的有效非流式响应', 'success')}
    </div>
    <div class="result-card"><span class="result-icon">${icon('check')}</span>
      <h3>实际推理验证成功</h3>
      <p>${esc(providerName(result.provider))}${providerAccount ? ` · ${esc(providerAccount)}` : ''} · ${esc(result.model)} · ${esc(result.wire)} · ${formatDuration(result.durationMs)}</p>
      ${result.requestId ? `<p class="mono" style="margin-top:6px">请求 ID：${esc(result.requestId)}</p>` : ''}
    </div>`;
    elements.drawerFooter.innerHTML = `
      ${result.requestId ? `<button class="button secondary" data-action="open-diagnostic-by-id" data-request-id="${esc(result.requestId)}">查看本次诊断</button>` : ''}
      ${canCodex ? `<button class="button secondary" data-action="configure-from-model" data-client="codex" ${targetAttrs}>配置 Codex</button>` : ''}
      ${canClaude ? `<button class="button secondary" data-action="configure-from-model" data-client="claude" ${targetAttrs}>配置 Claude</button>` : ''}
      <button class="button" data-action="close-drawer">完成</button>`;
    showToast('推理验证通过', `${providerName(result.provider)} / ${result.model}`);
  } catch (error) {
    if (store.drawerSeq !== seq || elements.drawerLayer.hidden) return;
    const isPrecheck = error.phase === 'catalog_precheck';
    const invalidResponse = error.phase === 'response_validation';
    elements.drawerBody.innerHTML = `<div class="test-steps">
      ${testStep('实时目录', isPrecheck ? '目录预检未通过（未发送推理请求）' : '模型目录已执行校验', isPrecheck ? '' : 'success')}
      ${testStep('原生请求', isPrecheck ? '未执行推理调用' : invalidResponse ? '已返回响应' : '推理请求未通过', invalidResponse ? 'success' : '')}
      ${testStep('结果判定', invalidResponse ? '测试未通过响应校验' : error.requestId ? '详见脱敏请求诊断' : '本次未产生推理诊断 ID', '')}
    </div>
    <div class="result-card error"><span class="result-icon">${icon('x')}</span>
      <h3>${esc(isPrecheck ? '目录预检未通过' : ERROR_LABELS[error.code] ? '推理验证未通过' : '测试失败')}</h3>
      <p>${esc(error.code || '')} · ${esc(errorMessage(error))}</p>
      ${error.requestId ? `<p class="mono" style="margin-top:6px">请求 ID：${esc(error.requestId)}</p>` : '<p style="margin-top:6px">未生成网关推理请求 ID，因此不跳转到其他历史记录。</p>'}
    </div>`;
    elements.drawerFooter.innerHTML = `
      ${error.requestId ? `<button class="button secondary" data-action="open-diagnostic-by-id" data-request-id="${esc(error.requestId)}">查看本次诊断</button>` : ''}
      <button class="button" data-action="close-drawer">关闭</button>`;
    await loadState({ silent: true });
  }
}

async function openDiagnosticById(requestId) {
  if (!requestId) return;
  const seq = ++store.drawerSeq;
  try {
    const result = await api(`/admin/api/logs?requestId=${encodeURIComponent(requestId)}`);
    if (seq !== store.drawerSeq) return;
    if (result.matched?.id === requestId) {
      openLogDrawer(result.matched);
    } else {
      showToast('未找到对应请求记录', `请求 ${requestId} 可能已轮转或超出日志上限，未以其他记录替代。`, true);
    }
  } catch (error) {
    showToast('无法查询诊断记录', errorMessage(error), true);
  }
}

function testStep(title, description, stateName) {
  const dot = stateName === 'success' ? icon('check') : stateName === 'running' ? icon('refresh', 'class="spin"') : '';
  return `<div class="test-step ${stateName}"><span class="test-step-dot">${dot}</span><div><strong>${esc(title)}</strong><small>${esc(description)}</small></div></div>`;
}

async function openClientDrawer(clientId, configure = false, targetOptions = {}) {
  const client = clientEntries(store.snapshot).find(item => item.id === clientId);
  if (!client) return;
  if (!configure) return openClientDetails(client);
  if (client.sessionClient) return openAntigravityGuide(client.sessionClient);
  if (clientId === 'vscode') {
    return openVSCodeGuide(client);
  }
  store.clientPreview = null;
  const seq = ++store.drawerSeq;
  await ensureGithubAccounts();
  if (store.drawerSeq !== seq) return;
  const saved = !targetOptions.provider && client.status === 'configured';
  const targetProvider = targetOptions.provider || (saved && client.provider) || 'unified';
  const targetAccount = targetOptions.account ?? (saved ? client.providerAccount : null) ?? '';
  const targetModel = targetOptions.model;
  openDrawer({
    eyebrow: clientId === 'codex' ? 'ChatGPT / Codex' : 'Claude Desktop',
    title: '配置本机 Gateway',
    body: `<div class="callout warning">${icon('alert')}<span>将先展示脱敏变更预览，再由你确认仅写入或同时重启；不会泄露本机密钥。</span></div>
      <div class="loading-shell" style="padding-top:20px"><div class="skeleton skeleton-card"></div></div>`,
  });
  const available = targetProvider === 'unified' || (providerState(targetProvider)?.supported
    && targetAccount && providerAccountState(targetProvider).accounts?.some(item => accountValue(item) === targetAccount));
  if (!available) {
    const reauth = targetAccount && targetProvider !== 'github' && providerState(targetProvider)?.supported
      ? `<button class="button" data-action="hub-reauth" data-client="${esc(clientId)}" data-provider="${esc(targetProvider)}" data-account="${esc(targetAccount)}">更新认证 · ${esc(targetAccount)}</button>` : '';
    elements.drawerBody.innerHTML = `${emptyState('原路由不可用', '未切换账户。请恢复原账户或选择其他供应商。',
      `${reauth}<button class="button secondary" data-action="hub-accounts">管理账户</button>`, true)}
      ${clientSupplierField(clientId, targetProvider, targetAccount)}`;
    elements.drawerFooter.innerHTML = '<button class="button secondary" data-action="close-drawer">取消</button>';
    return;
  }
  await ensureModels(targetProvider, false, targetAccount || undefined);
  if (store.drawerSeq !== seq || elements.drawerLayer.hidden) return;
  renderDesktopConfiguration(clientId, targetProvider, targetAccount, clientId === 'codex' ? targetModel : undefined);
}

function modelRecovery(client, provider, account, model) {
  const context = `data-client="${esc(client)}" data-provider="${esc(provider)}" data-account="${esc(account)}" data-model="${esc(model || '')}"`;
  return `<div class="hub-inline">
    <button class="button small secondary" data-action="refresh-client-target" ${context}>刷新模型目录</button>
    ${account && provider !== 'github' ? `<button class="button small secondary" data-action="hub-reauth" ${context}>更新认证 · ${esc(account)}</button>` : ''}
    <button class="button small secondary" data-action="hub-accounts">管理账户</button>
  </div>`;
}

function renderDesktopConfiguration(client, provider, account = '', explicitModel = '') {
  const codex = client === 'codex';
  const models = (store.models[modelCacheKey(provider, account || undefined)] || []).filter(model =>
    (!model.isDefaultAlias || provider !== 'unified')
    && (codex ? supportsCodexResponses(model) : supportsClaudeMessages(model)));
  const validModel = explicitModel ? models.some(model => model.id === explicitModel) : models.length > 0;
  elements.drawerBody.innerHTML = `<div class="callout">${icon('file')}<span>${codex
    ? '选择供应商即可。Rockfox 会准备 Codex 的默认模型，预览时不会改写文件。'
    : '选择供应商即可。Rockfox 会准备独立的 Claude Desktop 配置，模型在应用内选择。'}</span></div>
    <section class="drawer-section" style="margin-top:20px">
      ${clientSupplierField(client, provider, account, explicitModel)}
      ${explicitModel ? `<p class="field-note">从模型目录选定：${esc(models.find(model => model.id === explicitModel)?.display_name || explicitModel)}</p>` : ''}
      ${clientModelList(models)}
      ${!validModel ? `<p role="alert">${explicitModel ? '选定模型已不可用，请刷新目录或选择其他供应商。' : '此供应商没有可用于当前客户端的模型，请刷新目录或选择其他供应商。'}</p>
        ${modelRecovery(client, provider, account, explicitModel)}` : ''}
    </section>`;
  elements.drawerFooter.innerHTML = `<button class="button secondary" data-action="close-drawer">取消</button>
    <button class="button" data-action="preview-client-config" data-client="${client}" ${validModel ? '' : 'disabled'}>预览变更</button>`;
}

function clientSupplierRoutes() {
  const routes = [{ provider: 'unified', account: null, label: '统一 Gateway' }];
  for (const item of availableProviders()) {
    const accounts = providerAccountState(item.id).accounts || [];
    for (const entry of accounts) {
      const value = accountValue(entry);
      routes.push({ provider: item.id, account: value,
        label: accounts.length > 1 ? `${item.name} · ${entry.label && entry.label !== value ? `${entry.label} (${value})` : value}` : item.name });
    }
  }
  return routes;
}

function clientSupplierField(client, provider, account, model = '') {
  const routes = clientSupplierRoutes();
  if (client === 'vscode' && !account && provider !== 'unified' && provider !== 'github' && providerState(provider)?.supported) {
    routes.push({ provider, account: null, label: `${providerName(provider)} · 跟随默认账户（当前配置）` });
  }
  const matches = route => route.provider === provider && route.account === (account || null);
  return `<label class="field"><span class="field-label">供应商</span>
    <select id="configSupplier" data-client="${client}" data-model="${esc(model)}">
      ${routes.some(matches) ? '' : '<option selected disabled value="">请选择其他供应商</option>'}
      ${routes.map(route => `<option value="${esc(JSON.stringify([route.provider, route.account]))}" ${matches(route) ? 'selected' : ''}>${esc(route.label)}</option>`).join('')}
    </select></label>`;
}

async function previewClientConfig(clientId, explicitTarget = null) {
  const supplier = document.querySelector('#configSupplier');
  if (!explicitTarget && !supplier) return;
  const [selectedProvider, selectedAccount] = supplier ? JSON.parse(supplier.value) : [];
  const target = explicitTarget || { provider: selectedProvider, providerAccount: selectedAccount, model: supplier.dataset.model };
  const { provider, providerAccount, model } = target;
  store.clientConfigTarget = target;
  const seq = ++store.drawerSeq;
  elements.drawerBody.innerHTML = `<div class="callout">${icon('info')}<span>正在重新校验实时完整目录并生成脱敏变更计划…</span></div>
    <div class="loading-shell" style="padding-top:20px"><div class="skeleton skeleton-card"></div></div>`;
  elements.drawerFooter.innerHTML = '<button class="button secondary" data-action="close-drawer">取消</button>';
  try {
    const plan = await post('/admin/api/configure/preview', {
      client: clientId,
      provider,
      ...(model ? { model } : {}),
      ...(providerAccount ? { [provider === 'github' ? 'githubAccount' : 'providerAccount']: providerAccount } : {}),
    });
    if (store.drawerSeq !== seq || elements.drawerLayer.hidden) return;
    store.clientPreview = plan;
    renderClientPreview(plan);
  } catch (error) {
    if (store.drawerSeq !== seq || elements.drawerLayer.hidden) return;
    store.clientPreview = { client: clientId, provider, providerAccount, model };
    elements.drawerBody.innerHTML = `<div class="result-card error"><span class="result-icon">${icon('x')}</span>
      <h3>无法生成变更预览</h3>
      <p>${esc(error.code || '')} · ${esc(errorMessage(error))}</p>
    </div>${modelRecovery(clientId, provider, providerAccount, model)}`;
    elements.drawerFooter.innerHTML = `<button class="button secondary" data-action="back-client-config" data-client="${esc(clientId)}">返回修改</button>
      <button class="button" data-action="close-drawer">关闭</button>`;
  }
}

function renderClientPreview(plan) {
  const { body, footer } = renderClientPreviewParts(plan, { providerName });
  elements.drawerBody.innerHTML = body;
  elements.drawerFooter.innerHTML = footer;
}

async function submitClientConfiguration(clientId) {
  if (!document.querySelector('#configConfirmed')?.checked) return;
  const plan = store.clientPreview;
  if (!plan || plan.client !== clientId) return;
  const action = document.querySelector('#configRestart')?.checked ? plan.lifecycle.action : null;
  const seq = ++store.drawerSeq;
  const button = elements.drawerFooter.querySelector('[data-action="submit-client-config"]');
  button.disabled = true;
  button.classList.add('loading');
  button.innerHTML = `${icon('refresh')}写入中`;
  try {
    const result = await post('/admin/api/configure', {
      client: clientId,
      provider: plan.provider,
      ...(plan.model ? { model: plan.model } : {}),
      confirm: true,
      restart: action === 'restart',
      launch: action === 'start',
      lifecycleRevision: plan.lifecycle.revision,
      expectedHashes: plan.expectedHashes,
      ...(plan.providerAccount
        ? { [plan.provider === 'github' ? 'githubAccount' : 'providerAccount']: plan.providerAccount }
        : {}),
    });
    await loadState({ silent: true });
    if (seq !== store.drawerSeq || elements.drawerLayer.hidden) return;
    const clientName = clientId === 'codex' ? 'ChatGPT / Codex' : 'Claude Desktop';
    const execution = result.lifecycle;
    const message = execution.code ? errorMessage({ code: execution.code })
      : { restarted: '已重启应用。', started: '已启动应用。', saved: '已仅写入配置，未请求启动或重启。' }[execution.outcome];
    elements.drawerBody.innerHTML = `<div class="result-card"><span class="result-icon">${icon('check')}</span>
      <h3>客户端配置已写入</h3>
      <p>${result.backupCreated ? '已保留原配置私有备份。' : ''}${esc(message)} 请在客户端发起一次新对话，验证网关接入。</p></div>`;
    elements.drawerFooter.innerHTML = `
      ${execution.outcome === 'saved' || execution.outcome === 'launch_failed'
        ? `<button class="button secondary" data-action="hub-check-run" data-client="${esc(clientId)}">重新检测运行状态</button>` : ''}
      <button class="button" data-action="close-drawer">完成</button>`;
    showToast('客户端配置已写入', clientName);
  } catch (error) {
    if (seq !== store.drawerSeq || elements.drawerLayer.hidden) return;
    const changed = ['CONFIG_FILE_CHANGED_SINCE_PREVIEW', 'CONFIG_TARGET_CHANGED_SINCE_PREVIEW', 'CLIENT_STATE_CHANGED',
      'CLIENT_RUNNING_UNKNOWN', 'CLIENT_ACTIVATION_UNAVAILABLE', 'CLIENT_WINDOW_UNAVAILABLE'].includes(error.code);
    elements.drawerBody.innerHTML = `<div class="result-card error"><span class="result-icon">${icon('x')}</span>
      <h3>${changed ? '预览内容已变化' : '配置未写入'}</h3>
      <p>${esc(error.code || '')} · ${esc(errorMessage(error))}</p></div>`;
    elements.drawerFooter.innerHTML = `
      ${changed ? `<button class="button secondary" data-action="retry-preview-client" data-client="${esc(clientId)}">重新预览最新差异</button>` : ''}
      <button class="button" data-action="close-drawer">关闭</button>`;
  }
}

function confirmClientRestart(clientId) {
  if (clientId === 'antigravity-app') return openAntigravityGuide('app');
  const client = store.snapshot.clients.find(item => item.id === clientId);
  const member = store.snapshot.clientHub.members.find(item => item.id === clientId);
  const lifecycle = member?.lifecycle;
  if (lifecycle?.action !== 'restart') {
    showToast('请重新检测应用', errorMessage({ code: lifecycle?.issue || 'CLIENT_STATE_CHANGED' }), true);
    return loadState({ silent: true, clientRefresh: elements.refresh });
  }
  openDrawer({
    eyebrow: client.name,
    title: `重启 ${client.name}？`,
    body: '<p>重启会关闭当前窗口并加载最新配置。请先保存工作。</p>',
    footer: `<button class="button secondary" data-action="close-drawer">取消</button>
      <button class="button" data-action="restart-client-app" data-client="${esc(clientId)}" data-revision="${esc(lifecycle.revision)}">确认重启</button>`,
  });
}

async function restartClientFromDrawer(clientId) {
  const button = elements.drawerFooter.querySelector('[data-action="restart-client-app"]');
  if (button) {
    button.disabled = true;
    button.classList.add('loading');
    button.innerHTML = `${icon('refresh')}重启中`;
  }
  try {
    const res = await post('/admin/api/clients/restart', { client: clientId, confirm: true, revision: button?.dataset.revision });
    const success = res.outcome === 'restarted';
    showToast(success ? '客户端已重启' : '未完成重启',
      success ? '请在新会话中验证网关接入。' : errorMessage({ code: res.code }), !success);
    if (button?.isConnected) closeDrawer();
    await loadState({ silent: true });
  } catch (error) {
    showToast('重启失败', errorMessage(error), true);
    if (button?.isConnected) closeDrawer();
    await loadState({ silent: true });
  }
}

function openClientDetails(client) {
  const member = store.snapshot.clientHub.members.find(item => item.id === client.id);
  const installation = member?.installation;
  const health = member?.health;
  const failure = health?.lastFailure;
  const reasons = { localLimit: '本机并发限制', quota: '上游限流', auth: '认证', policy: '策略限制',
    cancelled: '已取消', timeout: '超时', other: '其他' };
  const issue = member?.issue || installation?.code;
  const authError = failure && member.lastCall?.id === failure.id && (failure.status === 401
    || /LOGIN_REQUIRED|ACCOUNT_UNAVAILABLE|INVALID_PROVIDER_TOKEN/.test(failure.code));
  const authProvider = authError ? failure.provider : client.provider;
  const authAccount = authError ? failure.account : client.providerAccount;
  const reauth = (authError || /LOGIN_REQUIRED|ACCOUNT_UNAVAILABLE|HTTP_401/.test(issue))
    && authAccount && authProvider !== 'github' && providerState(authProvider)?.supported;
  const repair = member?.restartRequired || issue || client.status !== 'configured' || client.attributed === false
    || client.catalogSync === 'manual';
  const unavailable = member?.unavailableModels || [];
  const rows = [
    ['安装状态', member && installationLabel(member)],
    ['安装位置', installation?.path],
    ['运行操作限制', member?.lifecycle?.issue && errorMessage({ code: member.lifecycle.issue })],
    ['聚焦限制', installation?.capabilities?.open && errorMessage({ code: installation.capabilities.open })],
    ['最近检测', installation?.checkedAt && formatTime(installation.checkedAt, true)],
    ['运行状态', installation?.running == null ? '无法确认' : installation.running ? '运行中' : '未运行'],
    ['应用配置', member?.restartRequired && '配置或模型目录在启动后更新，请保存工作后重启'],
    ['当前可用', member?.modelCount != null ? `${member.modelCount} 个模型${client.sessionClient ? '（非已启动会话的菜单）' : ''}` : '未能确认'],
    ['模型目录同步', client.catalogSync === 'manual' ? '手动管理：不会自动更新。可预览改用网关管理的目录。'
      : client.catalogSync === 'managed' ? (store.snapshot.gateway.development ? 'Dev 不在后台同步模型目录。' : '由网关自动同步') : null],
    ['检测提示', issue && errorMessage({ code: issue })],
    ['上次启动失败', member?.launchError && errorMessage({ code: member.launchError })],
    ['Copilot 扩展', client.id === 'vscode' && installation?.status === 'installed'
      && (installation.extensionDetected == null ? '无法确认，请在 VS Code 中检查扩展'
        : installation.extensionDetected ? '已发现，请在 VS Code 中确认是否启用' : '未在当前版本或默认扩展目录发现')],
    ['调用验证', member?.lastCall ? `${outcomeLabel(member.lastCall.outcome)} · ${formatTime(member.lastCall.timestamp, true)}`
      : '近 24 小时暂无可归属的调用记录'],
    ['调用归属', client.credentialProtected ? 'Claude 已加密保存密钥，调用归属以网关收到的认证请求为准。'
      : client.attributed === false ? '未识别专用密钥，重新配置后生效' : client.id === 'vscode'
      ? '使用 vscode.key 设置原生密钥，旧共享密钥无法归属' : null],
    ['近 24 小时', health && `${health.requests} 次 · 成功 ${health.successful} 次 · 失败 ${health.requests - health.successful} 次`],
    ['成功率', health?.successRate != null && `${health.successRate}%`],
    ['异常分布', health && Object.entries(health.failures).map(([reason, count]) => `${reasons[reason]} ${count}`).join(' · ')],
    ['最近异常', failure && `${formatTime(failure.timestamp, true)} · ${failure.code || `HTTP ${failure.status}`}`],
    ['配置状态', clientStatus(client)],
    ['接入方式', client.sessionClient && 'Enterprise Gateway · Chat Completions'],
    ['读取提示', ERROR_LABELS[client.error] || client.error],
    ['供应商', client.provider && providerName(client.provider)],
    ['账户', client.providerAccount],
    ['模型', client.model],
    ['配置名称', client.profile],
    ['检测到的地址', client.endpoint],
    ['当前网关', store.snapshot.gateway.url],
    ['配置路径', client.path],
  ].filter(([, value]) => value);
  openDrawer({
    eyebrow: client.name,
    title: '配置详情',
    body: `<div class="callout">${icon('info')}<span>${client.status === 'inactive' ? '请在客户端选用已有的 Local Copilot 配置。' : client.status === 'different_url' ? '请核对客户端中的网关地址和端口。' : ''}本机配置不代表实际使用情况，请在客户端发起对话验证。</span></div>
      <div class="hub-inline">
        ${reauth ? `<button class="button small" data-action="hub-reauth" data-client="${esc(client.id)}" data-account="${esc(authAccount)}" data-provider="${esc(authProvider)}">更新认证 · ${esc(authAccount)}</button>` : ''}
        ${repair ? `<button class="button small secondary" data-action="hub-repair" data-client="${esc(client.id)}">${member?.restartRequired && !member?.lifecycle?.issue ? '预览并重启' : '检查并修复'}</button>` : ''}
        ${member?.lifecycle?.issue ? `<button class="button small secondary" data-action="hub-check-run" data-client="${esc(client.id)}">重新检测运行状态</button>` : ''}
        ${failure?.id ? `<button class="button small secondary" data-action="open-diagnostic-by-id" data-request-id="${esc(failure.id)}">查看最近异常</button>` : ''}
      </div>
      <section class="drawer-section" style="margin-top:20px">
        <dl class="key-value-list">${rows.map(([label, value]) => `<div class="key-value-row"><dt>${esc(label)}</dt><dd>${esc(value || '—')}</dd></div>`).join('')}</dl>
        ${unavailable.length ? `<details class="hub-advanced"><summary>${unavailable.length} 项模型配置不可用</summary>
          <dl class="key-value-list">${unavailable.map(item => logDetailRow(item.id,
            `${[providerName(item.provider), item.account, actionLabel(item.wire)].filter(Boolean).join(' / ')} · ${errorMessage(item)}`)).join('')}</dl>
          <p>请刷新目录后在 VS Code 中核对这些模型；网关不会删除它们。</p></details>` : ''}
      </section>`,
    footer: '<button class="button" data-action="close-drawer">完成</button>',
  });
}

function openAntigravityGuide(client) {
  const { saved, error } = store.snapshot.antigravity.find(item => item.client === client);
  const targets = clientSupplierRoutes().filter(item => item.provider === 'unified'
    || (item.provider !== 'github' && /^[a-z0-9-]+$/.test(item.provider) && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(item.account)))
    .map(item => ({ ...item, key: item.account ? `${item.provider}:${item.account}` : item.provider }));
  const [unified] = targets;
  const target = saved ? targets.find(item => item.provider === saved.provider && item.account === saved.account) : unified;
  const state = { targets, client, gateway: store.snapshot.gateway,
    error: error ? errorMessage({ code: error }) : saved && !target ? '原账户已不可用，请重新选择。' : null };
  openDrawer({ eyebrow: `Google Antigravity ${client === 'app' ? 'App' : 'CLI'}`, title: '配置本机 Gateway', body: '' });
  const body = elements.drawerBody;
  const render = () => {
    const parts = antigravityGuide(state);
    body.innerHTML = parts.body;
    if (state.error && state.target) {
      body.insertAdjacentHTML('beforeend', modelRecovery(`antigravity-${client}`, state.target.provider, state.target.account, state.model));
      body.querySelector('[data-action="refresh-client-target"]').onclick = async event => {
        event.stopPropagation();
        event.currentTarget.disabled = true;
        const seq = store.drawerSeq;
        const { target, model } = state;
        await ensureModels(target.provider, true, target.account || undefined);
        if (seq === store.drawerSeq && target === state.target) await preview(target, model);
      };
    }
    if (state.saving) body.querySelectorAll('input, select').forEach(control => { control.disabled = true; });
    elements.drawerFooter.innerHTML = parts.footer;
    if (parts.footer) {
      const save = document.querySelector('#antigravitySave');
      if (save) save.onclick = () => submit(false);
      document.querySelector('#antigravityLaunch').onclick = () => submit(true);
    }
  };
  const submit = async launch => {
    const choice = state.plan.choices.find(item => item.model === state.model);
    if (state.saving || !choice || (launch && state.plan.issue)) return;
    const seq = ++store.drawerSeq;
    state.saving = true;
    render();
    try {
      const result = await post('/admin/api/antigravity/configure', {
        client, provider: state.target.provider, account: state.target.account, model: choice.model,
        revision: choice.revision, confirm: true, launch, restart: launch && state.plan.running,
      });
      if (seq !== store.drawerSeq) return;
      const messages = {
        saved: '已保存配置，未启动客户端。',
        started: 'App 已启动，请在新会话中验证模型回复。',
        restarted: 'App 已重启，请在新会话中验证模型回复。',
        terminal: '已请求在新终端启动 agy，请在终端确认运行状态。',
      };
      closeDrawer();
      if (result.outcome === 'launch_failed') {
        showToast('已保存，启动失败', errorMessage({ code: result.code }), true);
      } else {
        showToast('Google Antigravity', messages[result.outcome]);
      }
      await loadState({ silent: true, clientRefresh: result.outcome === 'restarted' ? elements.refresh : undefined });
    } catch (error) {
      if (seq !== store.drawerSeq) return;
      Object.assign(state, { saving: false, error: errorMessage(error), plan: null });
      render();
    }
  };
  const preview = async (target, model) => {
    const seq = ++store.drawerSeq;
    Object.assign(state, { target, model, loading: Boolean(target), error: null, plan: null });
    render();
    if (!target) return;
    try {
      const plan = await post('/admin/api/antigravity/preview', { client, provider: target.provider, account: target.account });
      if (seq !== store.drawerSeq) return;
      state.plan = plan;
    } catch (error) {
      if (seq !== store.drawerSeq) return;
      state.error = errorMessage(error);
    }
    state.loading = false;
    render();
  };
  body.onchange = event => {
    if (event.target.id === 'antigravityModel') {
      state.model = event.target.value || null;
      state.showModelOptions = true;
      render();
      document.querySelector('#antigravityModel')?.focus();
    } else if (event.target.id === 'antigravityTarget') {
      preview(targets.find(item => item.key === event.target.value), null);
    }
  };
  if (target && !error) preview(target, saved?.model ?? null);
  else render();
}

function openVSCodeGuide(client) {
  const { gateway, storage } = store.snapshot;
  const windows = gateway.platform === 'win32';
  const mac = gateway.platform === 'darwin';
  const directory = windows ? storage.stateDirectory.replace(/^~(?=\\|$)/, '%USERPROFILE%') : storage.stateDirectory;
  const fileManager = windows ? '资源管理器地址栏' : mac ? '访达的「前往文件夹」（⇧⌘G）' : '文件管理器地址栏';
  const provider = client.status === 'configured' ? client.provider : 'unified';
  const account = client.status === 'configured' ? client.providerAccount : null;
  openDrawer({
    eyebrow: 'VS Code Copilot',
    title: '配置 VS Code Copilot',
    body: `<p>VS Code 原生密钥只能在其密码框内填写；建好组后，模型列表由 Rockfox 自动备份并一键写入。</p>
      ${clientSupplierField('vscode', provider, account)}
      <section id="vscodeSetupFields" aria-live="polite"></section>`,
    footer: `<button class="button secondary" data-action="close-drawer">取消</button>
      <button class="button" data-action="hub-vscode-apply" data-client="vscode" disabled>一键写入模型并接入</button>`,
  });
  const section = elements.drawerBody.querySelector('#vscodeSetupFields');
  const supplier = elements.drawerBody.querySelector('#configSupplier');
  const applyButton = elements.drawerFooter.querySelector('[data-action="hub-vscode-apply"]');
  const load = async (refresh = false) => {
    const seq = ++store.drawerSeq;
    applyButton.disabled = true;
    applyButton.textContent = '一键写入模型并接入';
    if (!supplier.value) {
      section.innerHTML = '<p role="alert">原账户不可用，请恢复账户或选择其他供应商。</p>';
      return;
    }
    const [provider, account] = JSON.parse(supplier.value);
    const params = new URLSearchParams({ provider, ...(account ? { account } : {}), refresh });
    section.innerHTML = '<p role="status">正在准备模型配置…</p>';
    let models;
    let targetGroup;
    let conflict;
    try {
      const preview = await api(`/admin/api/clients/vscode/models?${params}`);
      ({ models, targetGroup, conflict } = preview);
      if (seq === store.drawerSeq) applyButton.dataset.revision = targetGroup?.ready ? preview.revision : '';
    } catch (error) {
      if (seq !== store.drawerSeq) return;
      section.innerHTML = `<p role="alert">${esc(errorMessage(error))}</p>`;
    }
    if (seq !== store.drawerSeq || !section.isConnected) return;
    if (!models?.length) {
      if (models) section.innerHTML = '<p role="alert">此供应商暂无兼容模型，请切换供应商或检查账户。</p>';
      section.insertAdjacentHTML('beforeend', `<button class="button secondary small">刷新模型目录</button>
        <button class="button secondary small" data-action="hub-accounts">管理账户</button>`);
      section.querySelector('button').onclick = () => load(true);
      return;
    }
    const type = { responses: 'Responses', messages: 'Messages', 'chat-completions': 'Chat Completions' }[models[0].apiType];
    const snippet = JSON.stringify(models, null, 2);
    const ready = Boolean(targetGroup?.ready) && !conflict;
    const groupName = targetGroup?.groupName || 'Rockfox Camp';
    const readyBanner = conflict
      ? `<div class="callout warning">${icon('alert')}<span>「${esc(groupName)}」组正在使用其他网关。切换时也要在 VS Code 中更新密钥，不能沿用原网关的密钥。</span></div>`
      : ready
        ? `<div class="callout">${icon('check')}<span>已检测到 VS Code 中的 <b>${esc(groupName)}</b> 组（<code>${esc(targetGroup.path)}</code>）。直接点下方「一键写入模型并接入」，Rockfox 会自动备份并更新全部 ${models.length} 个兼容模型，保留原生密钥和其他组。</span></div>`
        : '';
    section.innerHTML = `${readyBanner}${clientModelList(models)}
      <ol class="hub-steps vscode-steps">
        <li><details name="vs-setup" ${ready ? '' : 'open'}><summary><strong>1. 在 VS Code ${conflict ? '更新模型组密钥' : '添加模型组并填密钥'}${ready ? '（已完成，可跳过）' : ''}</strong></summary>
          <p>按 <kbd>${mac ? '⇧⌘P' : 'Ctrl+Shift+P'}</kbd>，运行 <b>Chat: Manage Language Models</b> → ${conflict
            ? `点击 <b>${esc(groupName)}</b> 组的齿轮，更新 <b>API Key</b>。`
            : '<b>Add Models</b> → <b>Custom Endpoint</b>，组名填 <b>Rockfox Camp</b>。'}</p>
          <p>把下方密钥文件夹路径粘贴到${fileManager}回车，用${windows ? '记事本' : mac ? '「文本编辑」' : '文本编辑器'}打开 <b>vscode.key</b>，将内容粘贴到 VS Code 的 <b>API Key</b> 密码框。</p>
          <button class="button small secondary" data-action="copy-text" data-text="${esc(directory)}">复制密钥文件夹路径</button>
          ${conflict ? '' : `<p><b>API Type</b> 选 <b>${type}</b>，保存完成建组即可，无需手改 JSON。</p>`}
          <details><summary>查看文件夹路径</summary><code>${esc(directory)}</code></details>
        </details></li>
        <li><details name="vs-setup" ${ready ? 'open' : ''}><summary><strong>2. 一键自动写入模型并完成接入</strong></summary>
          <p>点下方 <b>一键写入模型并接入</b>，Rockfox 会自动备份 <code>chatLanguageModels.json</code>，把这 ${models.length} 个模型写入 <b>${esc(groupName)}</b> 组并完成检测。</p>
        </details></li>
      </ol>
      ${conflict ? `<label class="hub-confirm"><input type="checkbox" id="hubReplace">我已更新 VS Code 密钥，确认切换到 ${gateway.development ? 'Rockfox Camp Dev' : 'Rockfox Camp'}</label>` : ''}
      <div id="vscodeFeedback" role="alert"></div>
      <p class="field-note">写入与检测只核对本机配置。要确认能用，请在 VS Code 聊天中选新模型发一条消息。</p>
      <details class="hub-advanced"><summary>非标准目录或需要手动复制？</summary>
        <p>如果你使用 VS Code Insiders 或便携版，可复制以下模型数组手动替换 <b>chatLanguageModels.json</b> 中 <code>"models": []</code> 的值，保存后点「仅检测已有配置」。</p>
        <div class="hub-inline">
          <button class="button small secondary" id="copyVSCodeModels">复制模型配置（${models.length} 个）</button>
          <button class="button small secondary" data-action="hub-verify" data-client="vscode">仅检测已有配置</button>
        </div>
        ${codeBlock(snippet)}
        <p>如果本机 Copilot 会话看不到模型，在设置中确认 <code>chat.agentHost.byokModels.enabled</code> 已开启。</p></details>`;
    section.querySelector('#copyVSCodeModels').onclick = () => copyText(snippet);
    const replace = section.querySelector('#hubReplace');
    if (replace) replace.onchange = () => { applyButton.disabled = !replace.checked; };
    applyButton.disabled = Boolean(replace);
  };
  supplier.onchange = () => load();
  void load();
}

function openLogDrawer(record) {
  if (!record) return;
  store.currentLog = record;
  openDrawer({
    eyebrow: '脱敏终态记录',
    title: actionLabel(record.action),
    body: `<div class="callout ${record.outcome === 'success' ? '' : 'error'}">${icon(record.outcome === 'success' ? 'check' : 'alert')}
      <span>${record.outcome === 'success' ? '请求已完成，终态结果为成功。' : `${esc(outcomeLabel(record.outcome))}发生在 ${esc(record.phase || '未标识')} 阶段。`}</span></div>
      <section class="drawer-section" style="margin-top:20px">
        <dl class="key-value-list">
          ${logDetailRow('Request ID', record.id || '—')}
          ${logDetailRow('账户', logAccount(record) || '—')}
          ${logDetailRow('供应商', record.provider ? providerName(record.provider) : '网关')}
          ${logDetailRow('来源', record.requestSource === 'admin' ? '控制台检查' : record.requestSource === 'client' ? '客户端请求' : '历史记录')}
          ${logDetailRow('模型', record.model || '—')}
          ${record.clientSlot ? logDetailRow('客户端档位', record.clientSlot) : ''}
          ${logDetailRow('协议', record.wire || '—')}
          ${record.upstreamWire === 'chat' ? logDetailRow('上游协议', 'Chat Completions（由 Camp 转换）') : ''}
          ${record.webSearchDisabled ? logDetailRow('内置网页搜索', '本次已停用，未改用实时联网搜索。') : ''}
          ${record.streamDone === undefined ? '' : logDetailRow('上游结束原因', record.finishReason || '未识别')}
          ${record.streamDone === undefined ? '' : logDetailRow('结束标记 [DONE]', record.streamDone ? '已收到' : '未读到')}
          ${record.streamTail ? logDetailRow('流末尾数据类型', record.streamTail) : ''}
          ${record.streamIssue ? logDetailRow('流式解析异常', record.streamIssue) : ''}
          ${logDetailRow('阶段', record.phase || '—')}
          ${logDetailRow('HTTP 状态', record.status || '—')}
          ${logDetailRow('结果', outcomeLabel(record.outcome))}
          ${logDetailRow('错误码', record.code || '—')}
          ${record.rejectedToolType ? logDetailRow('上游拒绝的工具类型', record.rejectedToolType) : ''}
          ${logDetailRow('耗时', formatDuration(record.durationMs))}
          ${record.firstTokenMs === undefined ? '' : logDetailRow('首 Token', formatDuration(record.firstTokenMs))}
          ${record.usage?.totalTokens === undefined ? '' : logDetailRow('Total tokens', formatTokens(record.usage.totalTokens))}
          ${record.usage?.cachedTokens === undefined ? '' : logDetailRow('缓存读取', formatTokens(record.usage.cachedTokens))}
          ${record.usage?.reasoningTokens === undefined ? '' : logDetailRow('Reasoning', formatTokens(record.usage.reasoningTokens))}
          ${logDetailRow('时间', formatTime(record.timestamp, true))}
        </dl>
      </section>
      <details class="drawer-section"><summary>完整脱敏记录</summary>${codeBlock(JSON.stringify(record, null, 2))}</details>`,
    footer: `<button class="button secondary" data-action="copy-current-log">${icon('copy')}复制记录</button><button class="button" data-action="close-drawer">完成</button>`,
  });
}

async function copyTextValue(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const active = document.activeElement;
    const input = document.createElement('textarea');
    input.value = text;
    input.setAttribute('readonly', '');
    input.style.position = 'fixed';
    input.style.opacity = '0';
    document.body.appendChild(input);
    input.select();
    let copied = false;
    try { copied = document.execCommand('copy'); }
    catch { copied = false; }
    input.remove();
    active?.focus?.({ preventScroll: true });
    return copied;
  }
}

async function copyText(text) {
  if (await copyTextValue(text)) {
    showToast('已复制', '内容已写入剪贴板。');
  } else {
    showToast('无法复制', '浏览器未授权剪贴板访问。', true);
  }
}

function showToast(title, message, isError = false) {
  const toast = document.createElement('div');
  toast.className = `toast ${isError ? 'error' : ''}`;
  toast.innerHTML = `${icon(isError ? 'alert' : 'check')}<div><strong>${esc(title)}</strong><small>${esc(message)}</small></div>`;
  elements.toasts.appendChild(toast);
  setTimeout(() => toast.remove(), 4200);
}

async function openModelCompareDrawer(leftKeyArg = '', rightKeyArg = '') {
  const instances = availableProviders().flatMap(provider =>
    (provider.accounts || []).map(account => {
      const accId = accountValue(account);
      return {
        key: `${provider.id}:${accId}`,
        provider: provider.id,
        account: accId,
        label: `${provider.shortName || provider.name} · ${account.label || accId}${provider.host ? ` (${provider.host})` : ''}`,
        shortLabel: `${provider.shortName || provider.name}/${accId}`,
        status: accountStatus(account),
        lastSuccessAt: account.catalog?.lastSuccessAt,
        quotaSource: store.quota?.rows?.find(row => row.provider === provider.id && row.account === accId)?.data?.source
          || (provider.kind === 'github' ? 'GitHub 周期额度（未查询）' : '未知'),
      };
    }));
  if (instances.length < 2) {
    showToast('需要至少两个账户实例', '添加第二个供应商或账户后即可进行只读模型对比。');
    return;
  }
  const leftKey = instances.find(i => i.key === (leftKeyArg || store.compareLeft))?.key || instances[0].key;
  const rightKey = instances.find(i => i.key === (rightKeyArg || store.compareRight) && i.key !== leftKey)?.key
    || instances.find(i => i.key !== leftKey).key;
  store.compareLeft = leftKey;
  store.compareRight = rightKey;
  const seq = ++store.drawerSeq;
  openDrawer({
    eyebrow: '模型目录 · 只读对比',
    title: '多账户模型能力对比',
    body: '<div class="loading-shell"><div class="skeleton skeleton-card"></div></div>',
    footer: '<button class="button" data-action="close-drawer">关闭</button>',
  });
  const leftInst = instances.find(i => i.key === leftKey);
  const rightInst = instances.find(i => i.key === rightKey);
  const [leftModels, rightModels] = await Promise.all([
    ensureModels(leftInst.provider, false, leftInst.account),
    ensureModels(rightInst.provider, false, rightInst.account),
  ]);
  if (store.drawerSeq !== seq || elements.drawerLayer.hidden) return;
  for (const instance of [leftInst, rightInst]) {
    const catalog = store.modelCatalogs[modelCacheKey(instance.provider, instance.account)];
    instance.uncertain = !catalog || catalog.partial || catalog.stale || catalog.refresh?.ok === false;
    instance.lastSuccessAt = catalog?.lastSuccessAt || instance.lastSuccessAt;
  }
  elements.drawerBody.innerHTML = renderModelComparisonDrawer({
    instances, leftKey, rightKey, leftModels, rightModels,
  });
}

async function openClientBackupsDrawer(clientId) {
  const client = clientEntries(store.snapshot).find(item => item.id === clientId);
  if (!client) return;
  store.restorePreview = null;
  const seq = ++store.drawerSeq;
  openDrawer({
    eyebrow: client.name,
    title: '受管配置备份恢复',
    body: '<div class="loading-shell"><div class="skeleton skeleton-card"></div></div>',
    footer: '<button class="button" data-action="close-drawer">关闭</button>',
  });
  try {
    const listed = await api(`/admin/api/clients/backups?client=${encodeURIComponent(clientId)}`);
    if (store.drawerSeq !== seq || elements.drawerLayer.hidden) return;
    elements.drawerBody.innerHTML = renderBackupListBody(listed);
  } catch (error) {
    if (store.drawerSeq !== seq || elements.drawerLayer.hidden) return;
    elements.drawerBody.innerHTML = `<div class="result-card error"><span class="result-icon">${icon('x')}</span>
      <h3>无法读取备份列表</h3><p>${esc(errorMessage(error))}</p></div>`;
  }
}

async function previewRestoreBackup(clientId, backupId) {
  const seq = ++store.drawerSeq;
  elements.drawerBody.innerHTML = '<div class="loading-shell"><div class="skeleton skeleton-card"></div></div>';
  elements.drawerFooter.innerHTML = '<button class="button secondary" data-action="close-drawer">取消</button>';
  try {
    const preview = await post('/admin/api/clients/restore/preview', { client: clientId, backupId });
    if (store.drawerSeq !== seq || elements.drawerLayer.hidden) return;
    store.restorePreview = preview;
    const { body, footer } = renderRestorePreviewParts(preview);
    elements.drawerBody.innerHTML = body;
    elements.drawerFooter.innerHTML = footer;
  } catch (error) {
    if (store.drawerSeq !== seq || elements.drawerLayer.hidden) return;
    elements.drawerBody.innerHTML = `<div class="result-card error"><span class="result-icon">${icon('x')}</span>
      <h3>无法预览备份</h3><p>${esc(error.code || '')} · ${esc(errorMessage(error))}</p></div>`;
    elements.drawerFooter.innerHTML = `<button class="button secondary" data-action="open-client-backups" data-client="${esc(clientId)}">返回列表</button>
      <button class="button" data-action="close-drawer">关闭</button>`;
  }
}

async function submitRestoreBackup(clientId) {
  if (!document.querySelector('#restoreConfirmed')?.checked) return;
  const preview = store.restorePreview;
  if (!preview || preview.client !== clientId) return;
  const button = elements.drawerFooter.querySelector('[data-action="submit-client-restore"]');
  if (button) {
    button.disabled = true;
    button.classList.add('loading');
    button.innerHTML = `${icon('refresh')}恢复中`;
  }
  try {
    const res = await post('/admin/api/clients/restore', {
      client: clientId,
      backupId: preview.backupId,
      expectedCurrentHash: preview.currentHash,
      expectedBackupHash: preview.backupHash,
      confirm: true,
    });
    await loadState({ silent: true });
    elements.drawerBody.innerHTML = `<div class="result-card"><span class="result-icon">${icon('check')}</span>
      <h3>配置已恢复</h3>
      <p>已从 <code>${esc(res.backupId)}</code> 恢复至 <code>${esc(res.restoredPath)}</code>${res.safetyBackupCreated ? '（恢复前已为原文件创建安全备份）' : ''}。</p></div>`;
    elements.drawerFooter.innerHTML = '<button class="button" data-action="close-drawer">完成</button>';
    showToast('配置已恢复', res.backupId);
  } catch (error) {
    const changed = error.code === 'CONFIG_FILE_CHANGED_SINCE_PREVIEW';
    elements.drawerBody.innerHTML = `<div class="result-card error"><span class="result-icon">${icon('x')}</span>
      <h3>${changed ? '配置文件已被外部修改' : '恢复未执行'}</h3>
      <p>${esc(error.code || '')} · ${esc(errorMessage(error))}</p></div>`;
    elements.drawerFooter.innerHTML = `
      ${changed ? `<button class="button secondary" data-action="preview-client-restore" data-client="${esc(clientId)}" data-backup-id="${esc(preview.backupId)}">重新预览</button>` : ''}
      <button class="button" data-action="close-drawer">关闭</button>`;
  }
}

function handlePageClick(event) {
  const viewButton = event.target.closest('[data-view-target]');
  if (viewButton) {
    navigate(viewButton.dataset.viewTarget);
    return;
  }
  const button = event.target.closest('[data-action]');
  if (!button || button.disabled) return;
  const action = button.dataset.action;
  if (action === 'refresh-state') loadState();
  if (action === 'change-startup') return changeStartup();
  if (action === 'refresh-startup') {
    store.startupMessage = '';
    return refreshStartup();
  }
  if (action === 'open-state-directory') return openStateDirectory(button);
  if (action === 'disable-remote-access') {
    void (async () => {
      try {
        await api('/admin/api/remote/config', { method: 'POST', body: { enabled: false, mode: 'local', confirm: true } });
        showToast('已关闭远程共享', '远程推理入口已停止，已有密钥状态保持不变。');
        await loadState(true);
      } catch (error) {
        showToast('关闭远程共享失败', errorMessage(error), true);
      }
    })();
    return;
  }
  if (action === 'revoke-remote-key') {
    const keyId = button.dataset.keyId;
    if (!keyId) return;
    void (async () => {
      try {
        await api(`/admin/api/remote/keys/${encodeURIComponent(keyId)}/revoke`, { method: 'POST', body: { confirm: true } });
        showToast('远程密钥已撤销', `${keyId} 已永久失效并中止相关在途请求。`);
        await loadState(true);
      } catch (error) {
        showToast('撤销远程密钥失败', errorMessage(error), true);
      }
    })();
    return;
  }
  if (action === 'check-github-cli') return loadGithubAccounts(true);
  if (action === 'usage-tab' && store.usageTab !== button.dataset.tab) {
    store.usageTab = button.dataset.tab;
    if (store.usageTab === 'billing') {
      store.billing = null;
      store.billingError = null;
    }
    renderCurrent();
    ensureUsagePage();
  }
  if (action === 'refresh-usage') refreshUsage();
  if (action === 'refresh-quota') loadQuota(true);
  if (action === 'refresh-billing') loadBilling(true);
  if (action === 'refresh-billing-scopes') {
    loadBillingScopes(true).then(scopes => scopes && loadBilling(true));
  }
  if (action === 'usage-range') {
    store.usageRange = button.dataset.range;
    loadGatewayUsage(store.usageRange, true);
  }
  if (action === 'refresh-models-all') refreshAllProviders();
  if (action === 'refresh-github-accounts') loadGithubAccounts(true);
  if (action === 'add-github-account') openGithubLoginDrawer();
  const more = button.closest('.connection-more');
  if (more) {
    more.open = false;
    more.querySelector('summary').focus();
  }
  if (action === 'account-reauth') openProviderLoginDrawer(button.dataset.provider, button.dataset.account);
  if (action === 'zhipu-guide') {
    const account = providerAccountState('zhipu').accounts.find(row => row.id === button.dataset.account);
    if (!account) return showToast('账户不可用', ERROR_LABELS.ZHIPU_LOGIN_REQUIRED, true);
    return openDrawer(zhipuGuide(account, providerEndpoint('zhipu', account.id, '')));
  }
  if (action === 'account-remove') openRemoveAccountDrawer(button.dataset.provider, button.dataset.account);
  if (action === 'account-models' || action === 'account-usage') {
    const { provider, account } = button.dataset;
    if (store.selectedProvider !== provider || selectedProviderAccount(provider) !== account) resetAccountData();
    store.selectedProvider = provider;
    store.selectedAccounts[provider] = account;
    syncProviderSelection();
    if (action === 'account-usage') store.usageTab = 'gateway';
    store.modelSearch = '';
    store.wireFilter = 'all';
    navigate(action === 'account-models' ? 'models' : 'usage');
  }
  if (action === 'set-default-github-account') setDefaultGithubAccount(button.dataset.account);
  if (action === 'set-default-provider-account') {
    setDefaultProviderAccount(button.dataset.provider, button.dataset.account);
  }
  if (action === 'assign-provider-account') {
    post('/admin/api/providers/accounts/assign', {
      provider: button.dataset.provider,
      account: button.dataset.account,
      confirm: true,
    }).then(async () => {
      await loadGithubAccounts(true);
      showToast('账户已分类', `${button.dataset.account} → ${providerName(button.dataset.provider)}`);
    }).catch(error => showToast('账户分类失败', errorMessage(error), true));
  }
  if (action === 'refresh-provider') ensureModels(button.dataset.provider, true, button.dataset.account);
  if (action === 'open-provider-test') openSmokeDrawer({ provider: button.dataset.provider, account: button.dataset.account });
  if (action === 'test-model') {
    openSmokeDrawer({
      provider: button.dataset.provider,
      account: button.dataset.account,
      model: button.dataset.model,
    });
  }
  if (action === 'open-model') {
    openModelDrawer(button.dataset.provider, button.dataset.model, button.dataset.account, button.dataset.listModel);
  }
  if (action === 'open-model-compare') openModelCompareDrawer();
  if (action === 'hub-catalog') {
    button.focus({ preventScroll: true });
    return clientHub.catalog();
  }
  if (action === 'hub-refresh') return loadState({ silent: true, clientRefresh: button });
  if (action === 'hub-repair') return clientHub.inspect(button.dataset.client, true);
  if (action === 'hub-check-updates') return clientHub.checkUpdates(button);
  if (action === 'client-upgrade') return clientHub.upgrade(button.dataset.client);
  if (action === 'hub-check-run') return clientHub.act(button);
  if (action === 'client-restart') return confirmClientRestart(button.dataset.client);
  if (action === 'client-run') return clientHub.run(button);
  if (action === 'client-remove') return clientHub.remove(button.dataset.client);
  if (action === 'client-diagnostics') {
    if (button.dataset.requestId) return openDiagnosticById(button.dataset.requestId);
    store.diagnosticSearch = '';
    store.diagnosticProvider = 'all';
    store.diagnosticAction = 'all';
    store.diagnosticOutcome = 'all';
    return navigate('diagnostics');
  }
  if (action === 'open-client-backups') openClientBackupsDrawer(button.dataset.client);
  if (action === 'clear-usage-history') clearHistoryRecords();
  if (action === 'open-diagnostic-by-id') openDiagnosticById(button.dataset.requestId);
  if (action === 'open-smoke') openSmokeDrawer();
  if (action === 'go-clients') navigate('clients');
  if (action === 'go-diagnostics') navigate('diagnostics');
  if (action === 'model-layout') {
    store.modelLayout = button.dataset.layout;
    for (const item of button.parentElement.querySelectorAll('[data-layout]')) {
      item.classList.toggle('active', item === button);
      item.setAttribute('aria-pressed', String(item === button));
    }
    document.querySelector('.model-catalog .catalog-results')?.setAttribute('data-layout', store.modelLayout);
  }
  if (action === 'client-details') return openClientDrawer(button.dataset.client);
  if (['configure-client', 'client-guide', 'hub-resume'].includes(action)) return clientHub.inspect(button.dataset.client);
  if (action === 'refresh-logs') ensureLogs(true);
  if (action === 'copy-log-summary') {
    const rows = logRows().slice(0, 100).map(record =>
      `${formatTime(record.timestamp, true)} · ${actionLabel(record.action)} · ${record.provider ? providerName(record.provider) : '网关'} · ${outcomeLabel(record.outcome)} · HTTP ${record.status || '—'}${record.code ? ` · ${record.code}` : ''} · ${record.id || ''}`);
    copyText(rows.join('\n') || '暂无诊断记录');
  }
  if (action === 'copy-text') copyText(button.dataset.text || '');
  if (action === 'open-log-index') {
    const records = store.snapshot.recent || [];
    const record = button.dataset.recordId
      ? records.find(item => item.id === button.dataset.recordId)
      : records[Number(button.dataset.index)];
    openLogDrawer(record);
  }
  if (action === 'open-diagnostic') {
    const record = logRows()[Number(button.dataset.record)];
    openLogDrawer(record);
  }
}

function handleDrawerClick(event) {
  const button = event.target.closest('[data-action]');
  if (!button || button.disabled) return;
  const action = button.dataset.action;
  if (action === 'refresh-client-target') {
    const { client, provider, account, model } = button.dataset;
    const seq = ++store.drawerSeq;
    button.disabled = true;
    return ensureModels(provider, true, account || undefined).then(() => {
      if (store.drawerSeq === seq) return openClientDrawer(client, true, { provider, account, model });
    });
  }
  if (action.startsWith('hub-')) return clientHub.act(button);
  if (action === 'close-drawer') closeDrawer();
  if (action === 'submit-smoke') submitSmoke();
  if (action === 'cancel-github-login') requestLoginFlow(store.loginSession, 'DELETE');
  if (action === 'confirm-remove-account') submitRemoveAccount(button.dataset.provider, button.dataset.account);
  if (action === 'test-model') {
    const { provider, account, model } = button.dataset;
    closeDrawer();
    openSmokeDrawer({ provider, account, model });
  }
  if (action === 'configure-from-model') {
    const { client, provider, account, model } = button.dataset;
    closeDrawer();
    clientHub.inspect(client, false, { provider, account: account || null, model: model || undefined });
  }
  if (action === 'open-diagnostic-by-id') {
    openDiagnosticById(button.dataset.requestId);
  }
  if (action === 'preview-client-config') previewClientConfig(button.dataset.client);
  if (action === 'retry-preview-client') {
    if (store.clientConfigTarget) previewClientConfig(button.dataset.client, store.clientConfigTarget);
  }
  if (action === 'back-client-config') {
    const target = store.clientConfigTarget;
    if (target) renderDesktopConfiguration(button.dataset.client, target.provider, target.providerAccount, target.model);
  }
  if (action === 'submit-client-config') submitClientConfiguration(button.dataset.client);
  if (action === 'restart-client-app') restartClientFromDrawer(button.dataset.client);
  if (action === 'open-client-backups') openClientBackupsDrawer(button.dataset.client);
  if (action === 'preview-client-restore') previewRestoreBackup(button.dataset.client, button.dataset.backupId);
  if (action === 'submit-client-restore') submitRestoreBackup(button.dataset.client);
  if (action === 'copy-login-code') copyGithubLoginCode();
  if (action === 'copy-text') copyText(button.dataset.text || '');
  if (action === 'copy-current-log') copyText(JSON.stringify(store.currentLog || {}, null, 2));
  if (action === 'go-diagnostics-close') {
    closeDrawer();
    navigate('diagnostics');
  }
}

function bindEvents() {
  document.addEventListener('compositionstart', event => { composingField = event.target; }, true);
  const finishComposition = event => {
    if (event.target !== composingField) return;
    composingField = null;
    if (renderDeferred) requestAnimationFrame(() => { if (renderDeferred) renderCurrent(); });
  };
  document.addEventListener('compositionend', finishComposition, true);
  document.addEventListener('focusout', finishComposition, true);
  document.querySelectorAll('.nav-item[data-view]').forEach(button => {
    button.addEventListener('click', () => navigate(button.dataset.view));
  });
  elements.sidebarSettings.addEventListener('click', () => navigate('settings'));
  elements.mobileMenu.addEventListener('click', () => document.body.classList.add('sidebar-open'));
  elements.sidebarOverlay.addEventListener('click', () => document.body.classList.remove('sidebar-open'));
  elements.refresh.addEventListener('click', () => {
    if (store.view === 'usage') refreshUsage();
    else if (store.view === 'diagnostics') ensureLogs(true);
    else if (store.view === 'models') ensureModels(store.selectedProvider, true);
    else {
      loadState();
    }
  });
  elements.page.addEventListener('click', handlePageClick);
  let pointerDownInMenu = false;
  document.addEventListener('pointerdown', event => {
    const menu = elements.page.querySelector('.connection-more[open]');
    pointerDownInMenu = Boolean(menu && menu.contains(event.target));
  }, true);
  document.addEventListener('pointerup', () => {
    setTimeout(() => { pointerDownInMenu = false; }, 0);
  }, true);
  document.addEventListener('click', event => {
    const menu = elements.page.querySelector('.connection-more[open]');
    if (menu && !menu.contains(event.target)) menu.open = false;
  });
  document.addEventListener('focusin', event => {
    // In WebKit/Safari, clicking a <button> inside <details> focuses the nearest tabindex ancestor
    // (#pageContent) on mousedown before click fires; ignore that so menu buttons stay clickable.
    if (pointerDownInMenu || event.target === elements.page) return;
    const menu = elements.page.querySelector('.connection-more[open]');
    if (menu && !menu.contains(event.target)) menu.open = false;
  });
  elements.page.addEventListener('keydown', event => {
    if (isComposing(event)) return;
    const menu = event.target.closest('.connection-more[open]');
    if (menu && event.key === 'Escape') {
      menu.open = false;
      menu.querySelector('summary').focus();
    }
  });
  elements.drawerLayer.addEventListener('click', event => {
    if (event.target === elements.drawerBackdrop) closeDrawer();
    else handleDrawerClick(event);
  });
  elements.drawerClose.addEventListener('click', closeDrawer);
  const filterPage = event => {
    if (isComposing(event)) return;
    if (event.target.id === 'modelSearch' && store.modelSearch !== event.target.value) {
      store.modelSearch = event.target.value;
      document.querySelector('#modelTableRegion').innerHTML = renderModelTable();
    }
    if (event.target.id === 'diagnosticSearch' && store.diagnosticSearch !== event.target.value) {
      store.diagnosticSearch = event.target.value;
      document.querySelector('#diagnosticTableRegion').innerHTML = renderDiagnosticTable();
    }
  };
  elements.page.addEventListener('input', filterPage);
  elements.page.addEventListener('compositionend', filterPage);
  elements.page.addEventListener('change', event => {
    if (event.target.id === 'trendModel') {
      store.trendModel = event.target.value;
      ensureOverviewUsage();
      return;
    }
    if (event.target.id === 'historyEnabledToggle') {
      updateHistorySettings({ enabled: event.target.checked });
      return;
    }
    if (event.target.id === 'historyRetentionSelect') {
      updateHistorySettings({ retentionDays: Number(event.target.value) });
      return;
    }
    if (event.target.id === 'addAccountProvider') {
      const provider = event.target.value;
      event.target.selectedIndex = 0;
      if (providerState(provider)?.supported) openProviderLoginDrawer(provider);
      return;
    }
    if (event.target.id === 'modelScope') {
      const { provider, account } = event.target.selectedOptions[0].dataset;
      store.selectedProvider = provider;
      if (account) store.selectedAccounts[provider] = account;
      syncProviderSelection();
      resetAccountData();
      renderCurrent();
      ensureModels(provider);
      return;
    }
    if (event.target.id === 'githubAccountSelect'
      || event.target.id === 'providerAccountSelect') {
      selectProviderAccount(store.selectedProvider, event.target.value);
    }
    if (event.target.id === 'usageProviderSelect') {
      store.selectedProvider = event.target.value;
      syncProviderSelection();
      resetAccountData();
      renderCurrent();
      if (store.view === 'usage') ensureUsagePage();
    }
    if (event.target.id === 'billingScope') {
      const [scope, ...accountParts] = event.target.value.split(':');
      store.billingScope = scope;
      store.billingAccount = accountParts.join(':');
      loadBilling();
    }
    if (event.target.id === 'billingMonth') {
      if (!event.target.value || !event.target.validity.valid) {
        renderCurrent();
        return;
      }
      const [year, month] = event.target.value.split('-').map(Number);
      if (Number.isInteger(year) && Number.isInteger(month)) {
        store.billingYear = year;
        store.billingMonth = month;
        loadBilling();
      }
    }
    if (event.target.dataset?.categoryFilter) {
      const cat = event.target.dataset.categoryFilter;
      if (event.target.checked) store.modelCategories.add(cat);
      else store.modelCategories.delete(cat);
      event.target.closest('.category-pill')?.classList.toggle('active', event.target.checked);
      document.querySelector('#modelTableRegion').innerHTML = renderModelTable();
    }
    if (event.target.id === 'wireFilter') {
      store.wireFilter = event.target.value;
      document.querySelector('#modelTableRegion').innerHTML = renderModelTable();
    }
    if (['diagnosticProvider', 'diagnosticAction', 'diagnosticOutcome'].includes(event.target.id)) {
      store[event.target.id] = event.target.value;
      document.querySelector('#diagnosticTableRegion').innerHTML = renderDiagnosticTable();
    }
  });
  elements.drawerLayer.addEventListener('change', async event => {
    if (event.target.id === 'restoreConfirmed') {
      const button = elements.drawerFooter.querySelector('[data-action="submit-client-restore"]');
      if (button) button.disabled = !event.target.checked;
    }
    if (event.target.id === 'compareLeft' || event.target.id === 'compareRight') {
      const left = document.querySelector('#compareLeft')?.value;
      const right = document.querySelector('#compareRight')?.value;
      if (left && right) openModelCompareDrawer(left, right);
    }
    if (event.target.id === 'configConfirmed') {
      const button = elements.drawerFooter.querySelector('[data-action="submit-client-config"]');
      if (button) button.disabled = !event.target.checked;
    }
    if (event.target.id === 'configRestart') {
      const button = elements.drawerFooter.querySelector('[data-action="submit-client-config"]');
      if (button) button.textContent = event.target.checked
        ? (store.clientPreview.lifecycle.action === 'restart' ? '写入并重启' : '写入并启动') : '仅写入配置';
    }
    if (event.target.id === 'smokeProvider') {
      const provider = event.target.value;
      const account = provider === 'unified' ? '' : (selectedProviderAccount(provider) || '');
      const seq = ++store.drawerSeq;
      elements.drawerBody.innerHTML = '<div class="loading-shell"><div class="skeleton skeleton-card"></div></div>';
      elements.drawerFooter.innerHTML = '';
      await ensureModels(provider, false, account || undefined);
      if (store.drawerSeq !== seq || elements.drawerLayer.hidden) return;
      renderSmokeForm(provider, undefined, smokeProviders(), account);
    }
    if (event.target.id === 'smokeAccount') {
      const provider = document.querySelector('#smokeProvider')?.value;
      const account = event.target.value;
      const seq = ++store.drawerSeq;
      elements.drawerBody.innerHTML = '<div class="loading-shell"><div class="skeleton skeleton-card"></div></div>';
      elements.drawerFooter.innerHTML = '';
      await ensureModels(provider, false, account || undefined);
      if (store.drawerSeq !== seq || elements.drawerLayer.hidden) return;
      renderSmokeForm(provider, undefined, smokeProviders(), account);
    }
    if (event.target.id === 'smokeModel') {
      const provider = document.querySelector('#smokeProvider')?.value;
      const account = document.querySelector('#smokeAccount')?.value
        || document.querySelector('#smokeProvider')?.dataset.account || '';
      renderSmokeForm(provider, event.target.value, smokeProviders(), account);
    }
    if (event.target.id === 'configSupplier' && event.target.dataset.client !== 'vscode') {
      const [provider, account] = JSON.parse(event.target.value);
      return openClientDrawer(event.target.dataset.client, true, { provider, account });
    }
  });
  window.addEventListener('hashchange', () => {
    store.view = readView();
    renderCurrent();
    window.scrollTo(0, 0);
    if (store.view === 'models') {
      ensureGithubAccounts().then(() => ensureModels(store.selectedProvider));
    }
    if (store.view === 'diagnostics') ensureLogs();
    if (store.view === 'settings') void refreshStartup();
    if (store.view === 'usage') ensureUsagePage();
    if (store.view === 'overview') ensureOverviewUsage();
    if (store.view === 'connections') ensureGithubAccounts();
    if (store.view === 'clients') {
      ensureGithubAccounts();
      void refreshClients();
    }
  });
  window.addEventListener('keydown', event => {
    if (isComposing(event)) return;
    if (elements.drawerLayer.hidden) {
      if (event.key === 'Escape') {
        const openMenu = document.querySelector('details.connection-more[open]');
        if (openMenu) {
          openMenu.open = false;
          openMenu.querySelector('summary')?.focus?.();
        }
      }
      return;
    }
    if (event.key === 'Escape') {
      if (clientHub.fromCatalog) {
        clientHub.catalog(true);
        return;
      }
      closeDrawer();
      return;
    }
    if (event.key !== 'Tab') return;
    const dialog = elements.drawerLayer.querySelector('[role="dialog"]');
    const focusable = [...dialog.querySelectorAll(
      'button:not(:disabled), input:not(:disabled), select:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])',
    )].filter(element => element.tabIndex >= 0 && element.offsetParent !== null);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable.at(-1);
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });
}

function init() {
  elements.page = document.querySelector('#pageContent');
  elements.offline = document.querySelector('#gatewayOffline');
  elements.offline.querySelector('button').onclick = () => loadState({ silent: true });
  elements.sidebarUrl = document.querySelector('#sidebarUrl');
  elements.connectionDot = document.querySelector('#connectionNavDot');
  elements.modelCount = document.querySelector('#modelNavCount');
  elements.lastUpdated = document.querySelector('#lastUpdated');
  elements.refresh = document.querySelector('#refreshButton');
  elements.mobileMenu = document.querySelector('#mobileMenu');
  elements.sidebarOverlay = document.querySelector('#sidebarOverlay');
  elements.sidebarSettings = document.querySelector('#sidebarSettings');
  elements.drawerLayer = document.querySelector('#drawerLayer');
  elements.drawerBackdrop = document.querySelector('#drawerBackdrop');
  elements.drawerClose = document.querySelector('#drawerClose');
  elements.drawerEyebrow = document.querySelector('#drawerEyebrow');
  elements.drawerTitle = document.querySelector('#drawerTitle');
  elements.drawerBody = document.querySelector('#drawerBody');
  elements.drawerFooter = document.querySelector('#drawerFooter');
  elements.toasts = document.querySelector('#toastRegion');
  bindEvents();
  loadState().then(() => {
    if (store.view === 'models') {
      ensureGithubAccounts().then(() => ensureModels(store.selectedProvider));
    }
    if (store.view === 'diagnostics') ensureLogs();
    if (store.view === 'usage') ensureUsagePage();
    if (store.view === 'overview') ensureOverviewUsage();
    if (store.view === 'connections') ensureGithubAccounts();
    if (store.view === 'clients') {
      ensureGithubAccounts();
    }
  });
  clearInterval(refreshTimer);
  refreshTimer = setInterval(() => {
    if (!document.hidden && elements.offline.hidden) loadState({ silent: true, automatic: true });
  }, 30_000);
}

init();
