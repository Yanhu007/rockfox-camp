const VIEW_META = {
  overview: { title: '总览' },
  connections: { title: '供应商连接', eyebrow: '账户管理', subtitle: '管理已添加的账户，复制接入地址或设置供应商默认账户。' },
  models: { title: '模型目录', eyebrow: '实时目录', subtitle: '只显示当前账户可见模型，并明确 Gateway 实际支持的协议。' },
  clients: { title: '客户端接入', eyebrow: '配置清单', subtitle: '预览变更、保留备份，再通过客户端完成一次原生验证。' },
  usage: { title: '用量与配额', eyebrow: 'ACCOUNT & GATEWAY', subtitle: '分别查看账户周期额度、官方账单和经过 Gateway 的真实 Token 消耗。' },
  diagnostics: { title: '请求诊断', eyebrow: '运行记录', subtitle: '默认关注异常；所有记录均已脱敏，不包含 Prompt 或响应正文。' },
  settings: { title: '系统信息' },
};

const ERROR_LABELS = {
  ADMIN_SESSION_REQUIRED: '管理会话已过期，请刷新页面。',
  INVALID_ADMIN_ORIGIN: '仅允许来自本机控制台的请求。',
  ADMIN_CSRF_ORIGIN_REQUIRED: '管理操作缺少同源请求标识。',
  GITHUB_LOGIN_REQUIRED: 'GitHub 尚未通过 gh 登录。',
  GITHUB_LOGIN_IN_PROGRESS: '该 GitHub 域已有登录流程正在进行。',
  GITHUB_ACCOUNT_CLASSIFICATION_REQUIRED: '请将该 github.com 账户明确归入 EMU 或 Personal Provider。',
  GITHUB_ACCOUNT_NOT_FOUND: '所选账户不属于当前 Provider。',
  PROVIDER_ACCOUNT_NOT_FOUND: '所选账户不属于当前 Provider。',
  PROVIDER_LOGIN_CONFIRMATION_REQUIRED: '请确认启动该 Provider 的登录流程。',
  M365_LOGIN_REQUIRED: 'Microsoft 365 尚未登录。',
  M365_PROVIDER_DISABLED: '当前平台不支持 M365 Copilot。',
  INVALID_LOCAL_KEY: '本机密钥无效。',
  MODEL_NOT_FOUND: '所选模型不在实时目录中。',
  MODEL_WIRE_NOT_SUPPORTED: '所选模型不支持这个协议。',
  INCOMPLETE_MODEL_CATALOG: '模型目录不完整或处于陈旧缓存状态，为保护现有客户端配置已取消写入，请刷新确认目录完整后再重试。',
  CONFIG_FILE_CHANGED_SINCE_PREVIEW: '目标配置文件在预览后已被外部修改，请重新预览最新差异后再写入。',
  CLIENT_RESTART_CONFIRMATION_REQUIRED: '请先确认重启客户端应用。',
  CATALOG_STALE: '目录刷新失败，当前展示的是上次成功缓存。',
  CATALOG_SNAPSHOT_CHANGED: '读取分页目录期间快照发生变化，请重试。',
  CATALOG_PAGINATION_LIMIT_EXCEEDED: '模型目录分页超出安全上限。',
  CONCURRENCY_LIMIT_EXCEEDED: '本机并发请求已达上限，请稍后再试。',
  LIVE_RESPONSES_MODEL_REQUIRED: 'Codex 需要支持 Responses 的实时模型。',
  LIVE_CLAUDE_MESSAGES_MODEL_REQUIRED: '当前供应商没有支持 Anthropic Messages（/v1/messages）的可用 Claude 模型，无法配置 Claude Desktop / Claude Code。',
  CODEX_PROVIDER_ALREADY_CONFIGURED: 'Codex 已存在本地 Gateway 配置，可先检查当前选择。',
  CLAUDE_BOOTSTRAP_CONFIGURATION_PRESENT: 'Claude 存在 Bootstrap 配置，请先在客户端中处理。',
  VSCODE_MANUAL_SECRET_REQUIRED: 'VS Code 必须使用原生 Secret Storage，不能在网页写入密钥。',
  CONFIGURATION_CONFIRMATION_REQUIRED: '请先确认配置变更。',
  SMOKE_CONFIRMATION_REQUIRED: '请确认发起固定的合成测试。',
  ADMIN_REQUEST_TOO_LARGE: '管理请求超过大小限制。',
  SMOKE_NO_TEXT: '测试响应没有返回文本。',
  REQUEST_TIMEOUT: '请求超时。',
  GATEWAY_BUSY: '网关并发已满。',
  UPSTREAM_REJECTED: '上游拒绝了请求。请核对模型权限、协议与已发送参数。',
  PROVIDER_CHECK_FAILED: '供应商目录查询失败。',
  COPILOT_QUOTA_HTTP_401: 'GitHub 凭据已失效，请重新登录 gh。',
  COPILOT_QUOTA_HTTP_403: '当前 GitHub 账户不能读取 Copilot 周期额度。',
  COPILOT_FEATURE_NOT_AUTHORIZED: '账户已登录，但组织策略未允许当前 Copilot API/CLI 功能。',
  INVALID_COPILOT_QUOTA: 'Copilot 返回了不可用的周期额度结构。',
  BILLING_ACCOUNT_REQUIRED: '请选择账单作用域。',
  INVALID_BILLING_ACCOUNT: '账单账户名称无效。',
  INVALID_BILLING_SCOPE: '账单作用域无效。',
  INVALID_BILLING_PERIOD: '账单月份无效。',
};

const store = {
  view: readView(),
  snapshot: null,
  models: {},
  modelCatalogs: {},
  logs: null,
  selectedProvider: 'unified',
  modelSearch: '',
  modelCategories: new Set(['chat', 'embedding', 'image', 'decision']),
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
  currentLog: null,
  drawerSeq: 0,
  clientPreview: null,
};

const elements = {};
let drawerReturnFocus = null;
let refreshTimer;

function readView() {
  const view = window.location.hash.replace(/^#/, '');
  return Object.hasOwn(VIEW_META, view) ? view : 'overview';
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]);
}

function icon(name, extra = '') {
  return `<svg aria-hidden="true" ${extra}><use href="#icon-${name}"></use></svg>`;
}

function errorMessage(error) {
  return ERROR_LABELS[error?.code] || error?.message || '操作失败，请查看诊断日志。';
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: 'same-origin',
    cache: 'no-store',
    ...options,
  });
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`服务返回了无法解析的响应（HTTP ${response.status}）。`);
  }
  if (!response.ok) {
    if (payload?.error?.code === 'ADMIN_SESSION_REQUIRED') {
      window.location.reload();
      return new Promise(() => {});
    }
    const error = new Error(payload?.error?.message || `请求失败（HTTP ${response.status}）。`);
    error.code = payload?.error?.code;
    error.requestId = payload?.error?.requestId || null;
    error.phase = payload?.error?.phase || null;
    throw error;
  }
  return payload;
}

async function post(path, body) {
  return api(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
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
  }
  if (view === 'diagnostics') {
    ensureLogs();
  }
  if (view === 'usage') {
    ensureUsagePage();
  }
  if (view === 'overview') {
    ensureGithubAccounts();
    ensureOverviewUsage();
  }
}

function statusLabel(status) {
  return {
    success: '成功',
    connected: '已连接',
    configured: '已配置',
    running: '运行中',
    unverified: '待验证',
    unsupported: '当前平台不支持',
    not_configured: '未配置',
    stale: '目录陈旧',
    rate_limited: '请求受限',
    policy_blocked: '策略受限',
    auth_error: '需要重新认证',
    error: '异常',
    failure: '失败',
    partial: '部分失败',
    timeout: '超时',
    cancelled: '已取消',
    neutral: '未执行',
    degraded: '已停止新请求',
  }[status] || status || '未知';
}

function statusBadge(status) {
  return `<span class="status-badge ${esc(status || 'neutral')}">${esc(statusLabel(status))}</span>`;
}

function providerName(provider) {
  if (provider === 'unified') return '统一 Gateway';
  const state = store.snapshot?.providers?.find(item => item.id === provider);
  if (state) return state.shortName || state.name;
  return {
    m365: 'Microsoft 365',
    github: 'GitHub Copilot',
    'microsoft-ghe': 'Microsoft GHE',
    'msft-ghe': 'MSFT GHE',
    'github-emu': 'GitHub Microsoft EMU',
    'github-personal': 'GitHub Personal',
  }[provider] || '未识别';
}

function providerLogo(provider, small = false) {
  return `<span class="provider-logo ${provider === 'm365' ? 'm365' : ''} ${small ? 'small' : ''}">${
    provider === 'm365' ? 'M' : provider === 'microsoft-ghe' ? 'MS' : provider === 'msft-ghe' ? 'MF' : 'GH'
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

function actionLabel(action) {
  return {
    health: '健康检查',
    models: '模型目录',
    model: '模型详情',
    messages: 'Messages',
    responses: 'Responses',
    tokens: 'Token 计数',
    chat: 'Chat Completions',
    embeddings: 'Embedding',
    images: 'Image Gen',
    decisions: 'Decision',
    'client-sync': '客户端同步',
    'login-m365': 'M365 登录',
  }[action] || (action === 'unknown' ? '内部请求' : action || '未知操作');
}

function outcomeLabel(outcome) {
  return outcome === 'success' ? '成功' : statusLabel(outcome);
}

function formatTime(value, withDate = false) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return '—';
  return new Intl.DateTimeFormat('zh-CN', withDate
    ? { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }
    : { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(date);
}

function relativeTime(value) {
  if (!value) return '尚未执行';
  const elapsed = Date.now() - Date.parse(value);
  if (!Number.isFinite(elapsed) || elapsed < 0) return formatTime(value);
  if (elapsed < 60_000) return '刚刚';
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)} 分钟前`;
  if (elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)} 小时前`;
  return `${Math.floor(elapsed / 86_400_000)} 天前`;
}

function formatDuration(value) {
  if (!Number.isFinite(value)) return '—';
  if (value < 1000) return `${Math.round(value)} ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)} s`;
  return `${(value / 60_000).toFixed(1)} min`;
}

function formatUptime(seconds) {
  if (!Number.isFinite(seconds)) return '—';
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor(seconds % 86_400 / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  if (days) return `${days} 天 ${hours} 小时`;
  if (hours) return `${hours} 小时 ${minutes} 分钟`;
  return minutes ? `${minutes} 分钟` : '不到 1 分钟';
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '—';
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / 1024 / 1024)} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${bytes} B`;
}

function formatTokens(value) {
  if (!Number.isFinite(value)) return '—';
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(value >= 10_000_000_000 ? 0 : 1)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(value >= 100_000 ? 0 : 1)}K`;
  return Math.round(value).toLocaleString('zh-CN');
}

function formatPercent(value, fraction = 0) {
  return Number.isFinite(value) ? `${value.toFixed(fraction)}%` : '—';
}

function formatQuantity(value) {
  return Number.isFinite(value)
    ? value.toLocaleString('zh-CN', { maximumFractionDigits: 3 })
    : '—';
}

function formatAmount(value) {
  return Number.isFinite(value)
    ? value.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 3 })
    : '—';
}

function planLabel(plan) {
  if (!plan) return 'GitHub Copilot';
  const normalized = String(plan)
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map(part => part[0].toUpperCase() + part.slice(1).toLowerCase())
    .join(' ');
  return /\bcopilot\b/i.test(normalized) ? normalized : `Copilot ${normalized}`;
}

function rangeLabel(range) {
  return { '1h': '最近 1 小时', '24h': '最近 24 小时', '7d': '最近 7 天', '30d': '最近 30 天' }[range]
    || range;
}

function pageHeader(meta, actions = '') {
  return `<section class="page-header">
    <h1>${esc(meta.title)}</h1>
    ${actions ? `<div class="page-actions">${actions}</div>` : ''}
  </section>`;
}

function emptyState(title, description, action = '', compact = false) {
  return `<div class="empty-state ${compact ? 'compact' : ''}">
    <div>
      <div class="empty-state-icon">${icon('activity')}</div>
      <h3>${esc(title)}</h3>
      <p>${esc(description)}</p>
      ${action}
    </div>
  </div>`;
}

function pauseRefresh() {
  return document.hidden || !elements.drawerLayer.hidden
    || elements.page.querySelector('details[open], input:focus, select:focus, textarea:focus, [aria-expanded="true"]')
    || !window.getSelection()?.isCollapsed;
}

async function loadState({ silent = false, automatic = false } = {}) {
  if (store.refreshing) return;
  store.refreshing = true;
  elements.refresh?.classList.add('loading');
  elements.refresh?.setAttribute('disabled', '');
  try {
    const next = await api('/admin/api/state');
    if (automatic && pauseRefresh()) return;
    store.snapshot = next;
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
    if (store.view === 'overview') ensureOverviewUsage();
    if (store.view === 'usage') ensureUsagePage();
  } catch (error) {
    elements.lastUpdated.textContent = '刷新失败';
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

async function ensureUsagePage(force = false) {
  if (store.view !== 'usage') return;
  const tab = store.usageTab;
  const provider = store.selectedProvider;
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
  document.querySelectorAll('.nav-item[data-view]').forEach(button => {
    const active = button.dataset.view === store.view;
    button.classList.toggle('active', active);
    button.setAttribute('aria-current', active ? 'page' : 'false');
  });
  document.title = `${VIEW_META[store.view].title} · Rockfox Gateway`;
  const renderers = {
    overview: renderOverview,
    connections: renderConnections,
    models: renderModels,
    clients: renderClients,
    usage: renderUsage,
    diagnostics: renderDiagnostics,
    settings: renderSettings,
  };
  const scroll = elements.page.scrollTop;
  elements.page.innerHTML = renderers[store.view]();
  elements.page.scrollTop = scroll;
}

function accountSummary() {
  const accounts = availableProviders().flatMap(provider => provider.accounts.map(account => ({
    provider: provider.id,
    account: accountValue(account),
    label: `${providerName(provider.id)} / ${account.label || accountValue(account)}`,
    status: accountStatus(account),
    stale: Boolean(account.catalog?.stale),
    error: account.catalog?.error || account.inference?.error || account.auth?.error || null,
    lastSuccessAt: account.catalog?.lastSuccessAt || account.catalog?.checkedAt || null,
    count: account.catalog?.modelCount,
  })));
  const catalogs = accounts.filter(item => Number.isFinite(item.count));
  const staleAccounts = accounts.filter(item => item.stale);
  return {
    total: accounts.length,
    usable: accounts.filter(item => item.status === '可用').length,
    connected: accounts.filter(item => ['可用', '已连接'].includes(item.status)).length,
    staleCount: staleAccounts.length,
    issues: accounts.filter(item => !['可用', '已连接'].includes(item.status)),
    models: catalogs.length ? catalogs.reduce((sum, item) => sum + item.count, 0) : null,
  };
}

function renderOverview() {
  const { gateway, recent, metrics } = store.snapshot;
  const address = `${gateway.url}/v1`;
  const counts = accountSummary();
  const usage = store.usageByRange['all:default:24h'];
  const activity = recent.filter(record => ['chat', 'messages', 'responses', 'models'].includes(record.action)).slice(0, 5);

  if (!counts.total) {
    return `${pageHeader(VIEW_META.overview, `网关 ${statusBadge(gateway.status)}`)}
      <section class="gateway-address">
        <span>统一 API 地址</span><code>${esc(address)}</code>
        <button class="button small" data-action="copy-text" data-text="${esc(address)}">${icon('copy')}复制地址</button>
      </section>
      <section class="onboarding-card">
        <h2>开始使用 Rockfox Gateway</h2>
        <p>本地网关已就绪。完成以下三步即可让 Codex、Claude Desktop 或 VS Code 通过本机路由访问模型。</p>
        <div class="onboarding-steps">
          <div class="onboarding-step"><strong>1. 添加供应商账户</strong><span>复用本机 gh 或原生 Broker 凭据，令牌不落盘。</span></div>
          <div class="onboarding-step"><strong>2. 核对模型并测试推理</strong><span>查看当前账户实时可见模型与真实支持的协议。</span></div>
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
  const latencyValue = metrics?.p95LatencyMs ? formatDuration(metrics.p95LatencyMs) : '—';
  const latencyDetail = usage
    ? `近 1 小时客户端 P95 · 24h ${formatTokens(usage.totalTokens)} (${usage.measuredRequests}/${usage.successfulRequests} 有 usage)`
    : '近 1 小时客户端 P95';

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
          <button class="button small secondary" data-action="refresh-provider" data-provider="${esc(item.provider)}" data-account="${esc(item.account)}">${icon('refresh')}刷新目录</button>
        </div>`).join('')}
      </div>
      <button class="panel-link" data-view-target="connections">管理账户 ${icon('arrow')}</button>
    </section>` : ''}
    <section class="gateway-stats">
      ${overviewMetric('已连接账户', `${counts.connected} / ${counts.total}`, `${counts.usable} 个最近推理成功${counts.issues.length ? ` · ${counts.issues.length} 项待处理` : ''}`)}
      ${overviewMetric('模型目录', counts.models ?? '—', counts.staleCount ? `${counts.staleCount} 个账户使用陈旧缓存` : '按已验证账户汇总')}
      ${overviewMetric('客户端成功率', clientSuccessValue, clientSuccessDetail)}
      ${overviewMetric('响应延迟 P95', latencyValue, latencyDetail)}
    </section>
    ${renderOverviewTrend(usage)}
    <section class="panel home-section">
      <header class="panel-header"><h2>最近请求</h2>
        <button class="panel-link" data-view-target="diagnostics">查看诊断 ${icon('arrow')}</button></header>
      ${activity.length ? requestTable(activity, true) : emptyState('暂无请求', '最近的模型查询与推理请求会显示在这里。', '', true)}
    </section>`;
}

function overviewMetric(label, value, detail) {
  return `<div class="overview-metric">
    <span>${esc(label)}</span>
    <strong>${esc(value)}</strong>
    <small>${esc(detail)}</small>
  </div>`;
}

function accountStatus(account) {
  if (account.overallState) {
    if (account.overallState === 'auth_error') return '需要重新认证';
    if (account.overallState === 'rate_limited') return '请求受限';
    if (account.overallState === 'policy_blocked') return '策略受限';
    if (account.overallState === 'stale') return '目录陈旧';
    if (account.overallState === 'error') return '连接失败';
    if (account.overallState === 'connected') {
      return account.inference?.outcome === 'success' ? '可用' : '已连接';
    }
    return '待验证';
  }
  const { state, catalog, inference } = account;
  const errors = [catalog?.error, inference?.error];
  if ((state && !['success', 'unknown'].includes(state))
    || errors.some(code => ['GITHUB_LOGIN_REQUIRED', 'M365_LOGIN_REQUIRED', 'M365_AUTH_FAILED', 'INVALID_PROVIDER_TOKEN'].includes(code))) {
    return '需要重新认证';
  }
  if (errors.some(code => /429|RATE_LIMIT/i.test(String(code || '')))) return '请求受限';
  if (errors.includes('COPILOT_FEATURE_NOT_AUTHORIZED')) return '策略受限';
  if (catalog?.stale) return '目录陈旧';
  if (errors.some(Boolean) || (inference && inference.outcome !== 'success')) return '连接失败';
  if (inference?.outcome === 'success') return '可用';
  return catalog ? '已连接' : '待验证';
}

function renderConnections() {
  const providers = store.snapshot.providers;
  const connected = providers.filter(provider => provider.accounts?.length);
  const options = providers.map(provider =>
    `<option value="${esc(provider.id)}" ${provider.supported ? '' : 'disabled'}>${esc(provider.shortName || provider.name)}${provider.host ? ` · ${esc(provider.host)}` : ''}${provider.supported ? '' : '（当前平台不支持）'}</option>`).join('');
  return `${pageHeader(VIEW_META.connections, `
    <label class="button add-account-picker">添加账户${icon('chevron')}
      <select id="addAccountProvider" aria-label="添加账户，选择供应商">
        <option value="" disabled selected>选择供应商</option>${options}
      </select>
    </label>
  `)}
    ${renderProviderAccounts(connected)}`;
}

function renderProviderAccounts(providers) {
  const unassigned = providerState('github-personal')?.unassignedAccounts || [];
  const rows = providers.flatMap(provider =>
    provider.accounts.map(account => {
      const accountId = accountValue(account);
      const accountUrl = providerEndpoint(provider.id, accountId);
      const label = account.label || account.login || account.id;
      const { auth, catalog, inference } = account;
      const status = accountStatus(account);
      const ready = provider.supported && status !== '需要重新认证';
      const multiple = provider.accounts.length > 1;
      const busy = store.loadingModels.has(modelCacheKey(provider.id, accountId));
      const target = `data-provider="${esc(provider.id)}" data-account="${esc(accountId)}"`;
      const authText = auth?.state === 'ready' || !auth ? '身份正常' : '需重新认证';
      const catalogText = !catalog ? '目录未检查'
        : catalog.stale
          ? `目录陈旧（${catalog.modelCount ?? 0} 模型缓存）`
          : catalog.error
            ? (catalog.state === 'rate_limited' ? '目录受限 (429)' : '目录异常')
            : `目录 ${catalog.modelCount} 个模型`;
      const catalogTip = catalog?.error
        ? `${ERROR_LABELS[catalog.error] || catalog.error}${catalog.lastSuccessAt ? ` · 上次成功 ${relativeTime(catalog.lastSuccessAt)}` : ''}`
        : relativeTime(catalog?.lastSuccessAt || catalog?.checkedAt);
      const inferenceText = !inference ? '推理未验证'
        : inference.outcome === 'success' ? '推理成功'
          : inference.category === 'rate_limited' ? '推理受限 (429)'
            : inference.category === 'local_limit' ? '本机并发受限'
              : `推理${outcomeLabel(inference.outcome)}`;
      return `<article class="connection-row">
        ${providerLogo(provider.id)}
        <div class="connection-info">
          <div class="connection-title">
            <strong>${esc(provider.shortName || provider.name)}</strong>
            <span>${esc(label)}</span>
            ${multiple && account.isDefault ? '<span class="account-tag default">默认</span>' : ''}
            <span class="connection-status" data-status="${status}">${provider.supported ? status : '平台不支持'}</span>
          </div>
          <div class="connection-checks">
            <span>${esc(authText)}</span>
            <span title="${esc(catalogTip)}">${esc(catalogText)}</span>
            <span title="${esc(ERROR_LABELS[inference?.error] || inference?.error || relativeTime(inference?.checkedAt))}">${esc(inferenceText)}</span>
          </div>
        </div>
        <div class="connection-actions">
          <button class="button small secondary" data-action="copy-text" data-text="${esc(accountUrl)}" title="${esc(accountUrl)}">${icon('copy')}复制地址</button>
          <button class="button small" data-action="open-provider-test" ${target} ${!ready || busy ? 'disabled' : ''}>${icon('bolt')}${busy ? '检查中…' : '测试'}</button>
          <details class="connection-more" name="connection-actions">
            <summary aria-label="${esc(label)} 的更多操作" title="更多操作">•••</summary>
            <div>
              <button data-action="refresh-provider" ${target} ${!ready || busy ? 'disabled' : ''}>刷新目录</button>
              <button data-action="account-models" ${target}>查看模型</button>
              <button data-action="account-usage" ${target}>查看用量</button>
              ${multiple && !account.isDefault ? `<button data-action="set-default-provider-account" ${target}>设为默认</button>` : ''}
              <button data-action="account-reauth" ${target} ${provider.supported ? '' : 'disabled'}>重新认证</button>
            </div>
          </details>
        </div>
      </article>`;
    }));
  const unassignedRows = unassigned.length
    ? `<section class="github-accounts-panel"><header class="github-accounts-heading"><div><span class="account-panel-kicker">GITHUB.COM CLASSIFICATION</span><h2>等待分类的 github.com 账户</h2><p>自动识别失败时必须明确归入 EMU 或 Personal，不能跨 Provider 复用。</p></div></header><div class="github-account-list">${unassigned.map(account =>
      `<div class="github-account-row"><div class="github-account-avatar">${esc(account.login.slice(0, 2).toUpperCase())}</div><div class="github-account-main"><strong>${esc(account.login)}</strong><small>${esc(account.classificationError || '')}</small></div><div class="github-account-actions"><button class="button small" data-action="assign-provider-account" data-provider="github-emu" data-account="${esc(account.login)}">归入 EMU</button><button class="button small secondary" data-action="assign-provider-account" data-provider="github-personal" data-account="${esc(account.login)}">归入 Personal</button></div></div>`,
    ).join('')}</div></section>`
    : '';
  return `<div class="provider-account-workspace">
    <section class="github-accounts-panel account-directory">
      <header class="panel-header compact"><h2>已添加的账户 · ${rows.length}</h2>
        <div class="github-accounts-actions">
          <button class="button small secondary" data-action="refresh-github-accounts">刷新账户</button>
          ${rows.length ? `<button class="button small secondary" data-action="refresh-models-all">${icon('refresh')}刷新全部目录</button>` : ''}
        </div>
      </header>
      <div class="github-account-list">${rows.join('') || emptyState('尚未添加账户', '点击「添加账户」，选择供应商并完成登录。', '', true)}</div>
      <div class="unified-account-route">
      <div><strong>统一 Gateway 接入</strong><span>合并所有已登录 GitHub 账户与支持的其他 Provider，模型按来源分组。</span></div>
      <code>${esc(store.snapshot.gateway.url)}/v1</code>
      <button class="button small secondary" data-action="copy-text" data-text="${esc(`${store.snapshot.gateway.url}/v1`)}">${icon('copy')}复制统一地址</button>
    </div></section>
    ${unassignedRows}
  </div>`;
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

function endpointLabel(endpoint) {
  if (endpoint === '/responses') return 'Responses';
  if (endpoint === '/v1/messages') return 'Messages';
  if (endpoint === '/chat/completions') return 'Chat';
  if (endpoint === '/embeddings' || endpoint === '/v1/embeddings') return 'Embeddings';
  if (endpoint === 'ws:/responses') return 'WS Responses';
  if (endpoint.includes('count_tokens')) return '计数';
  if (endpoint.includes('compact')) return '压缩';
  if (endpoint.includes('/images/')) return 'Images';
  if (endpoint.includes('/decisions')) return 'Decisions';
  if (endpoint.includes('/systemone')) return 'SystemOne';
  return endpoint;
}

function wireForEndpoint(endpoint) {
  if (endpoint === '/responses') return 'responses';
  if (endpoint === '/v1/messages') return 'messages';
  if (endpoint === '/chat/completions') return 'chat';
  if (endpoint === '/embeddings' || endpoint === '/v1/embeddings') return 'embeddings';
  if (endpoint === '/v1/images/generations') return 'images';
  if (endpoint === '/v1/decisions') return 'decisions';
  if (endpoint === '/v1/systemone') return 'systemone';
  return '';
}

function preferredModel(models) {
  const preferredIds = [
    'gpt-6.1-sol',
    'gpt-5.6-sol',
    'gpt-61-sol',
    'claude-haiku-5.5',
    'claude-sonnet-4.5',
  ];
  for (const id of preferredIds) {
    const match = models.find(model => model.id === id);
    if (match) return match;
  }
  return models.find(model =>
    Array.isArray(model.supported_endpoints)
      && model.supported_endpoints.includes('/responses'))
    || models[0];
}

function modelCategoryOf(model) {
  if (model?.category) return model.category;
  const endpoints = Array.isArray(model?.supported_endpoints) ? model.supported_endpoints : [];
  const type = typeof model?.capabilities?.type === 'string' ? model.capabilities.type.toLowerCase() : '';
  if (endpoints.some(ep => ['/responses', '/v1/messages', '/chat/completions'].includes(ep))) return 'chat';
  if (type === 'embeddings' || endpoints.some(ep => ep === '/embeddings' || ep === '/v1/embeddings')) return 'embedding';
  if (type === 'image' || endpoints.some(ep => ep.startsWith('/v1/images/'))) return 'image';
  if (type === 'decisions' || endpoints.some(ep => ep === '/v1/decisions' || ep === '/v1/systemone')) return 'decision';
  return 'others';
}

function modelCategoryLabel(category) {
  return {
    chat: 'Chat',
    embedding: 'Embedding',
    image: 'Image Gen',
    decision: 'Decision',
    others: 'Others',
  }[category] || 'Others';
}

function modelWires(model) {
  const endpoints = Array.isArray(model?.supported_endpoints) ? model.supported_endpoints : [];
  const category = modelCategoryOf(model);
  const wires = [];
  if (endpoints.includes('/responses')) wires.push('responses');
  if (endpoints.includes('/v1/messages')) wires.push('messages');
  if (endpoints.includes('/chat/completions')) wires.push('chat');
  if (category === 'embedding') wires.push('embeddings');
  if (endpoints.includes('/v1/images/generations') || category === 'image') wires.push('images');
  if (endpoints.includes('/v1/decisions')) wires.push('decisions');
  if (endpoints.includes('/v1/systemone')) wires.push('systemone');
  return [...new Set(wires)];
}

function modelProtocolSummary(model, category, protocols) {
  if (category === 'chat') return protocols.join(' · ');
  if (category === 'embedding') return '/v1/embeddings';
  if (category === 'image') {
    const endpoints = (model.supported_endpoints || []).filter(ep => ep.startsWith('/v1/images/'));
    return endpoints.length ? endpoints.join(' · ') : '/v1/images/generations';
  }
  if (category === 'decision') {
    const endpoints = (model.supported_endpoints || []).filter(ep => ep === '/v1/decisions' || ep === '/v1/systemone');
    return endpoints.length ? endpoints.join(' · ') : '/v1/decisions';
  }
  return '暂不对外提供';
}

function filteredModels(models) {
  const query = store.modelSearch.trim().toLowerCase();
  return models.filter(model => {
    const category = modelCategoryOf(model);
    if (!store.modelCategories.has(category)) return false;
    const text = [model.id, model.display_name, model.name, model.groupLabel, modelCategoryLabel(category)].join(' ').toLowerCase();
    return text.includes(query) && (store.wireFilter === 'all'
      || modelWires(model).includes(store.wireFilter));
  });
}

function renderCatalogRow(model) {
  const endpoints = Array.isArray(model.supported_endpoints) ? model.supported_endpoints : [];
  const protocols = endpoints.filter(wireForEndpoint).map(endpointLabel);
  const category = modelCategoryOf(model);
  const wires = modelWires(model);
  const protocolText = modelProtocolSummary(model, category, protocols);
  const id = esc(model.id);
  const name = model.display_name || model.name || model.catalogModelId;
  const exactProvider = store.selectedProvider === 'unified'
    ? (model.provider || 'unified')
    : store.selectedProvider;
  const exactAccount = model.providerAccount || model.githubAccount
    || (exactProvider === 'unified' ? '' : selectedProviderAccount(exactProvider) || '');
  const exactModelId = store.selectedProvider === 'unified'
    ? (model.catalogModelId || model.id)
    : model.id;
  const target = `data-provider="${esc(exactProvider)}" data-account="${esc(exactAccount)}" data-model="${esc(exactModelId)}" data-list-model="${id}"`;
  return `<tr>
    <td><button class="catalog-name" data-action="open-model" ${target} title="${id}">
      <strong>${esc(name || model.id)}</strong>
    </button></td>
    <td class="catalog-category"><span class="category-badge ${esc(category)}">${esc(modelCategoryLabel(category))}</span></td>
    <td class="catalog-protocol">${esc(protocolText)}</td>
    <td><div class="catalog-actions">
      <button class="model-test-button" data-action="copy-text" data-text="${id}" title="复制模型 ID: ${id}" aria-label="复制模型 ID ${id}">${icon('copy')}</button>
      <button class="model-test-button" data-action="test-model" ${target} ${wires.length ? '' : 'disabled title="Others 类别暂不对外提供"'}>${icon('bolt')}测试推理</button>
    </div></td>
  </tr>`;
}

function renderModelTable() {
  if (store.loadingModels.has(modelCacheKey())) {
    return `<div class="loading-shell" style="padding:28px"><div class="skeleton skeleton-card"></div></div>`;
  }
  const models = store.models[modelCacheKey()];
  const provider = store.snapshot.providers.find(item => item.id === store.selectedProvider);
  if (store.selectedProvider !== 'unified' && !provider?.supported) {
    return emptyState('当前平台不支持该供应商', provider?.platformNote || '');
  }
  if (!models) {
    return emptyState('尚未读取实时模型目录', '模型名称与协议会随当前账户授权实时变化。',
      `<button class="button small" data-action="refresh-provider" data-provider="${esc(store.selectedProvider)}">${icon('refresh')}读取实时目录</button>`);
  }
  const unified = store.selectedProvider === 'unified';
  const catalog = unified ? models.filter(model => !model.isDefaultAlias) : models;
  const filtered = filteredModels(catalog);
  const catalogResult = store.modelCatalogs[modelCacheKey()];
  const groups = new Map();
  for (const model of filtered) {
    const key = unified ? model.group || model.provider : store.selectedProvider;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(model);
  }
  const count = new Set(filtered.map(model => model.catalogModelId || model.id)).size;
  const tables = [...groups.values()].map(rows => {
    const first = rows[0];
    const label = first.groupLabel || first.group || providerName(first.provider || store.selectedProvider);
    const table = `<table aria-label="${esc(label)}">
      <thead><tr><th>模型</th><th>类别</th><th>协议 / 端点</th><th>操作</th></tr></thead>
      <tbody>${rows.map(renderCatalogRow).join('')}</tbody>
    </table>`;
    return unified ? `<details class="catalog-group" open>
      <summary>${esc(label)} <span>${rows.length} 个模型</span></summary>${table}
    </details>` : table;
  }).join('');
  const staleWarning = catalogResult?.stale || catalogResult?.refresh?.ok === false
    ? `<div class="callout warning model-catalog-warning">${icon('alert')}<span>目录刷新失败（${esc(ERROR_LABELS[catalogResult.refresh?.error || catalogResult.refresh_error?.code] || catalogResult.refresh?.error || catalogResult.refresh_error?.code || '上游暂不可用')}），当前展示上次成功缓存${catalogResult.lastSuccessAt ? `（${esc(formatTime(catalogResult.lastSuccessAt, true))}）` : ''}；客户端自动同步已暂停以保护现有配置。</span></div>`
    : '';
  const partialWarning = catalogResult?.partial
    ? `<div class="callout warning model-catalog-warning">${icon('alert')}<span>统一目录已跳过 ${catalogResult.errors.length} 个当前不可用或陈旧实例；可用 Provider 仍可正常使用，但客户端目录写入会等待目录完整。</span></div>`
    : '';
  return `${staleWarning}${partialWarning}
  <div class="model-table-summary" role="status">
    <span><strong>${count}</strong> 个模型 · <strong>${groups.size}</strong> 个账户实例</span>
    <span>显示 ${filtered.length} / ${catalog.length} 条记录${unified ? ' · 已隐藏默认别名' : ''}${catalogResult?.lastSuccessAt ? ` · 目录时间 ${esc(relativeTime(catalogResult.lastSuccessAt))}` : ''}</span>
  </div>
  <div class="catalog-results" data-layout="${store.modelLayout}">${tables ||
    emptyState('没有匹配的模型', '调整搜索关键词或协议筛选。', '', true)}</div>`;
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

function capabilityLabel(value) {
  return {
    tool_calls: '工具调用',
    parallel_tool_calls: '并行工具',
    structured_outputs: '结构化输出',
    vision: '视觉输入',
    streaming: '流式输出',
  }[value] || value.replaceAll('_', ' ');
}

function renderModelCapability(model) {
  const capabilities = model.capabilities || {};
  const limits = capabilities.limits || {};
  const vision = limits.vision || {};
  const supports = Object.entries(capabilities.supports || {})
    .filter(([, value]) => value === true || Array.isArray(value) && value.length)
    .map(([name, value]) => ({
      name: capabilityLabel(name),
      value: Array.isArray(value) ? value.join(' / ') : null,
    }));
  const endpoints = Array.isArray(model.supported_endpoints) ? model.supported_endpoints : [];
  return { capabilities, limits, vision, supports, endpoints };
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
  const { capabilities, limits, vision, supports, endpoints } = renderModelCapability(model);
  const stats = usage?.byModel?.find(item =>
    (provider !== 'unified' ? item.provider === provider : item.provider === model.provider)
    && item.model === (model.catalogModelId || model.id)
    && (!model.providerAccount || item.providerAccount === model.providerAccount)
    && (!model.githubAccount || item.githubAccount === model.githubAccount));
  const policyState = model.policy?.state || '未声明';
  const category = modelCategoryOf(model);
  const declaredEndpoints = [...endpoints];
  if (category === 'embedding' && !declaredEndpoints.some(ep => ep === '/embeddings' || ep === '/v1/embeddings')) {
    declaredEndpoints.push('/v1/embeddings');
  } else if (category === 'image' && !declaredEndpoints.includes('/v1/images/generations')) {
    declaredEndpoints.push('/v1/images/generations');
  }
  const endpointRows = declaredEndpoints.map(endpoint => ({
    endpoint,
    status: wireForEndpoint(endpoint) ? 'Gateway 已实现'
      : endpoint === 'ws:/responses' ? '上游 WebSocket 声明 · Gateway 未代理'
        : '目录声明 · 当前未使用',
  }));
  elements.drawerBody.innerHTML = `
    <section class="model-identity">
      <span class="model-id-badge">${esc(model.vendor || providerName(provider))}</span>
      <code>${esc(model.id)}</code>
      <p>${esc(model.preview ? 'Preview 模型' : '正式模型')} · ${esc(policyState)} · ${esc(model.model_picker_category || '未分类')}</p>
      ${model.policy?.terms ? `<p>${esc(model.policy.terms)}</p>` : ''}
    </section>
    <section class="drawer-section model-detail-section">
      <p class="drawer-section-title">容量与类型</p>
      <div class="model-limit-grid">
        ${modelLimit('Context', limits.max_context_window_tokens, 'tokens')}
        ${modelLimit('Prompt', limits.max_prompt_tokens, 'tokens')}
        ${modelLimit('Output', limits.max_output_tokens, 'tokens')}
        ${modelLimit('类型', capabilities.type || '—')}
      </div>
    </section>
    <section class="drawer-section model-detail-section">
      <p class="drawer-section-title">能力</p>
      <div class="model-capability-list">${supports.length
        ? supports.map(item => `<div><span>${esc(item.name)}</span><strong>${esc(item.value || '支持')}</strong></div>`).join('')
        : '<p class="field-note">目录没有声明额外能力。</p>'}</div>
      ${vision && Object.keys(vision).length ? `<dl class="key-value-list">
        ${logDetailRow('图片上限', vision.max_prompt_images === undefined ? '—' : `${vision.max_prompt_images} 张`)}
        ${logDetailRow('单图上限', formatBytes(vision.max_prompt_image_size))}
        ${logDetailRow('图片类型', Array.isArray(vision.supported_media_types)
          ? vision.supported_media_types.join(', ') : '—')}
      </dl>` : ''}
    </section>
    <details class="drawer-section model-detail-section catalog-technical">
      <summary>技术信息与协议支持</summary>
      <dl class="key-value-list">
        ${logDetailRow('Vendor', model.vendor || '—')}
        ${logDetailRow('Family', capabilities.family || model.version || '—')}
        ${logDetailRow('Tokenizer', capabilities.tokenizer || '—')}
        ${logDetailRow('Version', model.version || '—')}
      </dl>
      <div class="model-endpoint-list">${endpointRows.map(item =>
        `<div><code>${esc(item.endpoint)}</code><span>${esc(item.status)}</span></div>`).join('')}</div>
    </details>
    <section class="drawer-section model-detail-section">
      <p class="drawer-section-title">Gateway 近 30 天统计</p>
      ${stats ? `<div class="model-stats-grid">
        ${modelLimit('请求', stats.requests)}
        ${modelLimit('Total tokens', stats.totalTokens)}
        ${modelLimit('缓存读取', stats.cachedTokens)}
        ${modelLimit('P95', stats.p95LatencyMs, 'ms')}
      </div>` : `<div class="callout">${icon('info')}<span>当前 Gateway 尚无该模型的成功 usage 记录。</span></div>`}
    </section>
    ${model.warning_message ? `<div class="callout warning">${icon('alert')}<span>${esc(model.warning_message)}</span></div>` : ''}
  `;
  const wires = modelWires(model);
  const canCodex = wires.includes('responses');
  const canClaude = /^claude-/i.test(exactModelId) && wires.includes('messages');
  const targetAttrs = `data-provider="${esc(provider)}" data-account="${esc(account)}" data-model="${esc(exactModelId)}"`;
  elements.drawerFooter.innerHTML = `
    <button class="button secondary" data-action="copy-text" data-text="${esc(model.id)}">${icon('copy')}复制模型 ID</button>
    ${canCodex ? `<button class="button secondary" data-action="configure-from-model" data-client="codex" ${targetAttrs}>配置 Codex</button>` : ''}
    ${canClaude ? `<button class="button secondary" data-action="configure-from-model" data-client="claude" ${targetAttrs}>配置 Claude</button>` : ''}
    <button class="button" data-action="test-model" ${targetAttrs} ${wires.length ? '' : 'disabled'}>${icon('bolt')}测试推理</button>`;
}

function modelLimit(label, value, suffix = '') {
  const formatted = Number.isFinite(value) ? Number(value).toLocaleString('zh-CN') : String(value ?? '—');
  return `<div><span>${esc(label)}</span><strong>${esc(formatted)}${suffix ? `<small>${esc(suffix)}</small>` : ''}</strong></div>`;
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
  showToast(failures ? '部分连接未验证' : '连接已刷新',
    failures ? `${failures} 个账户未能读取实时模型目录。` : '账户状态已按实时模型目录更新。',
    Boolean(failures));
}

function clientDescription(client) {
  return {
    codex: '选择 Responses 模型，添加并切换供应商。',
    claude: '新建并选用独立的 Claude-3p 配置。',
    vscode: '在 VS Code 中添加自定义端点并保存密钥。',
  }[client.id] || '';
}

function clientStatus(client) {
  return {
    configured: '已接入',
    different_url: '未接入',
    inactive: '未接入',
    not_configured: '未接入',
    error: '配置异常',
  }[client.status] || '未接入';
}

function renderClients() {
  const { clients, gateway } = store.snapshot;
  const base = `${gateway.url}/v1`;
  const rows = clients.map(client => {
    const logo = client.id === 'codex' ? 'CX' : client.id === 'claude' ? 'C' : '</>';
    const logoClass = client.id === 'claude' ? 'claude' : client.id === 'vscode' ? 'vscode' : '';
    const guide = client.id === 'vscode';
    const label = guide ? '配置指引' : client.status === 'not_configured' ? '开始配置' : '新增配置';
    return `<section class="client-quick-row">
        <span class="client-logo ${logoClass}">${logo === '</>' ? icon('code') : logo}</span>
        <div class="client-config-title">
          <h2>${esc(client.name)}</h2>
          <p>${esc(clientDescription(client))}</p>
        </div>
        <span class="client-state" data-state="${esc(client.status)}">${clientStatus(client)}</span>
        <div class="client-quick-actions">
          <button class="button small secondary" data-action="client-details" data-client="${esc(client.id)}">详情</button>
          <button class="button small" data-action="${guide ? 'client-guide' : 'configure-client'}" data-client="${esc(client.id)}">${label}</button>
        </div>
    </section>`;
  }).join('');
  return `${pageHeader({ ...VIEW_META.clients, eyebrow: '本机网关', subtitle: '在支持自定义 API 地址的本机应用中手动接入，或使用下方快捷配置。' })}
    <section class="client-api">
      <h2>通用 API 接入</h2>
      <p>统一地址汇集所有可用供应商和账户的模型。仅限本机应用和脚本，不支持浏览器直接请求。</p>
      <div class="client-api-base"><strong>Base URL</strong><code>${esc(base)}</code>
        <button class="button secondary small" data-action="copy-text" data-text="${esc(base)}">${icon('copy')}复制地址</button>
      </div>
      <p><strong>API Key</strong>　使用私有状态目录中的 <code>proxy.key</code>，仅在受信任客户端的密钥栏填写，不要使用上游令牌。控制台不显示或复制密钥。</p>
      <p><strong>模型 ID</strong>　从 <a href="#models">模型目录</a> 或 <code>GET /v1/models</code> 复制完整 ID，格式为 <code>供应商/账户/模型</code>。</p>
      <details><summary>接入示例 · OpenAI 与 Anthropic</summary>
        <p>OpenAI 兼容客户端使用上方 Base URL，按模型支持的协议调用 <code>POST /v1/responses</code> 或 <code>POST /v1/chat/completions</code>。</p>
        <p>自动追加 /v1 的 Anthropic 客户端填写 <code>${esc(gateway.url)}</code>，使用支持 <code>POST /v1/messages</code> 的模型。</p>
        ${codeBlock(`curl "${base}/models" -H "Authorization: Bearer $GATEWAY_API_KEY"`)}
        <p>命令示例假定本机已安全设置环境变量 GATEWAY_API_KEY。</p>
      </details>
    </section>
    <section class="client-workspace">
      <header class="client-workspace-head">
        <div><h2>快捷配置</h2><p>仅检查本机配置文件，不代表客户端已发送请求。请在客户端发起对话验证。</p></div>
        <span class="client-workspace-note">写入前备份 · 写入后验证</span>
      </header>
      ${rows}
    </section>`;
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

function renderUsageTimeline(summary, showCache = false) {
  if (!summary || !summary.timeline?.some(bucket => bucket.totalTokens > 0)) {
    return emptyState('这段时间还没有可统计的 usage',
      '请求成功并返回 token usage 后，会在这里显示输入、输出与缓存趋势。', '', true);
  }
  const maximum = Math.max(1, ...summary.timeline.map(bucket => bucket.totalTokens));
  return `<div class="usage-timeline">${summary.timeline.map((bucket, index) => {
    const input = bucket.totalTokens ? bucket.inputTokens / maximum * 100 : 0;
    const output = bucket.totalTokens ? bucket.outputTokens / maximum * 100 : 0;
    const label = summary.range === '7d' || summary.range === '30d'
      ? new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit' }).format(new Date(bucket.timestamp))
      : new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' }).format(new Date(bucket.timestamp));
    const tooltip = `${label} · 输入 ${formatTokens(bucket.inputTokens)} · 输出 ${formatTokens(bucket.outputTokens)}`
      + (showCache ? ` · 缓存命中率 ${formatPercent(bucket.cacheHitRate, 1)}` : '');
    return `<div class="usage-time-bucket" title="${esc(tooltip)}" aria-label="${esc(tooltip)}" role="img">
      ${showCache && Number.isFinite(bucket.cacheHitRate) ? `<i class="cache-point" style="bottom:${bucket.cacheHitRate}%"></i>` : ''}
      <div class="usage-time-bars">
        <span class="usage-input" style="height:${Math.max(bucket.inputTokens ? 4 : 0, input)}%"></span>
        <span class="usage-output" style="height:${Math.max(bucket.outputTokens ? 4 : 0, output)}%"></span>
      </div>
      <span>${index === 0 || index === summary.timeline.length - 1
        || index === Math.floor(summary.timeline.length / 2) ? esc(label) : ''}</span>
    </div>`;
  }).join('')}</div>
  <div class="usage-legend"><span><i class="usage-input"></i>输入</span><span><i class="usage-output"></i>输出</span>
    ${showCache ? '<span><i class="cache-point"></i>缓存命中率（0–100%）</span>' : ''}</div>`;
}

function renderUsageModels(summary) {
  if (!summary?.byModel?.length) {
    return emptyState('暂无模型消耗', '完成一次经过网关的推理请求后，模型统计会出现在这里。', '', true);
  }
  return `<div class="table-wrap"><table class="data-table">
    <thead><tr><th>模型</th><th>请求</th><th>Total tokens</th><th>Input / Output</th><th>缓存命中</th><th>P95 / tok/s</th></tr></thead>
    <tbody>${summary.byModel.map(item => {
      const hitRate = item.cacheHitRate;
      const successful = item.successfulRequests ?? item.requests;
      const failed = item.failedRequests ?? 0;
      return `<tr>
        <td><div class="table-primary mono">${esc(item.model)}</div><div class="table-secondary">${esc(providerName(item.provider))}${item.providerAccount || item.githubAccount ? ` · ${esc(item.providerAccount || item.githubAccount)}` : ''} · ${item.measuredRequests}/${successful} 成功请求有 usage${failed ? ` · ${failed} 失败` : ''}</div></td>
        <td>${item.requests}${failed ? `<div class="table-secondary">${successful} 成功</div>` : ''}</td>
        <td class="mono">${formatTokens(item.totalTokens)}</td>
        <td class="mono">${formatTokens(item.inputTokens)} / ${formatTokens(item.outputTokens)}</td>
        <td>${hitRate === null ? '—' : formatPercent(hitRate, hitRate % 1 ? 1 : 0)}</td>
        <td class="mono">${formatDuration(item.p95LatencyMs)}<div class="table-secondary">${Number.isFinite(item.averageOutputTokensPerSecond) ? `${item.averageOutputTokensPerSecond.toFixed(1)} tok/s` : '— tok/s'}</div></td>
      </tr>`;
    }).join('')}</tbody>
  </table></div>`;
}

function renderUsage() {
  const key = `${store.selectedProvider === 'unified' ? 'all' : store.selectedProvider}:${selectedProviderAccount() || 'default'}:${store.usageRange}`;
  const current = store.usageRequest?.key === key && store.usageRequest.cache === store.usageByRange;
  const summary = current && store.usageByRange[key];
  const tab = store.usageTab;
  const accountOptions = tab === 'quota' ? '' : accountModelOptions();
  const tabs = [['gateway', '网关用量'], ['quota', '账户额度'], ['billing', '官方账单']].map(([id, label]) =>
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
          ${summary.historyWindow?.truncated ? `<div class="callout warning">${icon('alert')}<span>审计日志仅加载最近 ${summary.historyWindow.loadedRecords.toLocaleString('zh-CN')} 条记录（最早 ${esc(formatTime(summary.historyWindow.earliestRecordAt, true))}），较长时间窗口可能不包含更早历史。</span></div>` : ''}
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

function logAccount(record) {
  return record.providerAccount || record.githubAccount || '';
}

function logRows() {
  const query = store.diagnosticSearch.trim().toLowerCase();
  const outcome = store.diagnosticOutcome;
  return (store.logs || []).filter(record => {
    const provider = record.provider || '';
    const account = logAccount(record);
    const text = [record.id, record.action, record.code, record.model, provider, account,
      providerName(provider), record.status, record.requestSource].join(' ').toLowerCase();
    return (!query || text.includes(query))
      && (outcome === 'all' || (outcome === 'issues'
        ? record.action !== 'unknown' && record.outcome !== 'success' : record.outcome === outcome))
      && (store.diagnosticAction === 'all' || record.action === store.diagnosticAction)
      && ['all', provider, `${provider}/${account}`].includes(store.diagnosticProvider);
  }).reverse();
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
          ...['responses', 'chat', 'messages', 'tokens', 'models', 'model', 'health'].map(key => [key, actionLabel(key)])])}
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

function codeBlock(value) {
  return `<div class="code-wrap"><pre class="code-block">${esc(value)}</pre><button class="code-copy" data-action="copy-text" data-text="${esc(value)}" aria-label="复制内容">${icon('copy')}</button></div>`;
}

function renderSettings() {
  const { gateway, limits, storage, providers } = store.snapshot;
  const connected = providers.filter(provider => provider.supported).length;
  const serviceName = gateway.platform === 'darwin' ? 'macOS LaunchAgent'
    : gateway.platform === 'win32' ? 'Windows 计划任务' : '持久启动';
  const serviceStatus = storage.serviceInstalled === null
    ? 'neutral'
    : storage.serviceInstalled ? 'configured' : 'not_configured';
  const startCommand = `node cli.mjs serve --port ${new URL(gateway.url).port}`;
  const healthCommand = `node cli.mjs models --provider unified --port ${new URL(gateway.url).port}`;
  return `${pageHeader(VIEW_META.settings)}
  <section class="settings-grid">
    <div class="stack">
      <div class="panel">
        <header class="panel-header"><div class="panel-title"><h2>运行时</h2><p>值来自当前 Node 进程</p></div>${statusBadge(gateway.status)}</header>
        <dl class="setting-list">
          ${settingRow('网关地址', '推理与健康 API 的回环地址', `<strong class="mono">${esc(gateway.url)}</strong>`)}
          ${settingRow('管理控制台', '仅同源 HttpOnly 会话可访问', `<strong class="mono">${esc(gateway.adminUrl)}</strong>`)}
          ${settingRow('Node 版本', '网关实际运行时', `<strong class="mono">${esc(gateway.node)}</strong>`)}
          ${settingRow('进程状态', '活跃并发 / 最大并发', `<strong>${store.snapshot.metrics.active} / ${limits.maximumConcurrent}</strong>`)}
          ${settingRow('支持的供应商', '根据当前平台筛选', `<strong>${connected} / ${providers.length}</strong>`)}
          ${settingRow('请求限制', '总超时与单次请求体', `<strong>${formatDuration(limits.timeoutMs)} · ${formatBytes(limits.maximumRequestBytes)}</strong>`)}
        </dl>
      </div>
      <details class="panel system-commands">
        <summary>启动与诊断命令</summary>
        <div class="panel-body">
          <p class="drawer-section-title">启动前台进程</p>
          ${codeBlock(startCommand)}
          <p class="drawer-section-title" style="margin-top:18px">鉴权模型目录检查</p>
          ${codeBlock(healthCommand)}
        </div>
      </details>
    </div>
    <div class="stack">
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
      <div class="panel">
        <header class="panel-header compact"><div class="panel-title"><h2>持久化</h2></div></header>
        <dl class="setting-list">
          ${settingRow('状态目录', '凭据与审计数据只在工作目录之外', `<span class="mono">${esc(storage.stateDirectory)}</span>`)}
          ${settingRow('登录启动', serviceName, statusBadge(serviceStatus))}
          ${settingRow('服务配置', '永久安装后再写入', `<span class="mono">${esc(storage.servicePath)}</span>`)}
        </dl>
      </div>
      <div class="callout warning">${icon('alert')}<span>管理页面不支持显示、复制或轮换 proxy.key。需要终端操作时只从私有状态目录读取。</span></div>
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
  drawerReturnFocus = document.activeElement;
  elements.drawerEyebrow.textContent = eyebrow;
  elements.drawerTitle.textContent = title;
  elements.drawerBody.innerHTML = body;
  elements.drawerFooter.innerHTML = footer;
  elements.drawerLayer.hidden = false;
  document.body.style.overflow = 'hidden';
  requestAnimationFrame(() => elements.drawerClose.focus());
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

function openProviderLoginDrawer(provider, account) {
  clearTimeout(store.loginSession?.timer);
  const broker = providerState(provider)?.kind === 'm365';
  openDrawer({
    eyebrow: providerState(provider)?.host || 'Microsoft Native Broker',
    title: account ? `重新认证 ${providerName(provider)}` : `添加 ${providerName(provider)} 账户`,
    body: `<section class="device-login">
      ${account ? `<strong>请选择账户 ${esc(account)}</strong>` : ''}
      <p>${broker ? '请在 Windows 的 Microsoft Broker 窗口中完成登录。' : '开始后会尝试打开验证页，请在页面中输入一次性代码。'}</p>
    </section>`,
    footer: `<button class="button secondary" data-action="close-drawer">取消</button>
      <button class="button" data-action="start-github-login">开始登录</button>`,
  });
  store.loginSession = { provider, broker, root: elements.drawerBody.firstElementChild };
}

function ownsLoginDrawer(session) {
  return session && store.loginSession === session && !elements.drawerLayer.hidden
    && elements.drawerBody.contains(session.root);
}

async function requestLoginFlow(session, method) {
  if (!ownsLoginDrawer(session)) return;
  clearTimeout(session.timer);
  const request = ++session.revision;
  const { provider, broker, root } = session;
  const path = '/admin/api/providers/accounts/login';
  let flow;
  try {
    flow = method === 'POST'
      ? await post(path, { provider, confirm: true })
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
      showToast(`${providerName(provider)} 账户已连接`, flow.addedAccounts?.join('、') || '登录成功。');
      await loadGithubAccounts(true);
    }
    return;
  }
  if (!['starting', 'waiting'].includes(flow.status)) {
    root.innerHTML = `<p role="alert">登录未完成：${esc(ERROR_LABELS[flow.error] || flow.error || '登录已失效')}</p>`;
    elements.drawerFooter.innerHTML = '<button class="button" data-action="close-drawer">关闭</button>';
    store.loginSession = null;
    return;
  }
  const url = !broker && safeLoginVerificationUrl(flow.verificationUrl, providerState(provider)?.host);
  if (!session.flow || session.flow.code !== flow.code || session.flow.verificationUrl !== flow.verificationUrl) {
    root.innerHTML = broker
      ? '<p role="status">正在等待 Windows Broker 授权，完成后将自动刷新账户。</p>'
      : `${flow.code ? `<span>在验证页输入一次性代码</span>
          <code>${esc(flow.code)}</code>
          <span>${esc(url || '正在等待验证地址…')}</span>
          <div><button class="button" data-action="copy-login-code">${icon('copy')}复制代码</button>
          ${url ? `<a class="button secondary" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${icon('external')}打开验证页</a>` : ''}</div>` : ''}
        <p role="status">${icon('clock')}${flow.code ? '等待授权，完成后将自动刷新账户。' : '正在获取一次性代码…'}</p>`;
  }
  if (!session.flow) {
    elements.drawerFooter.innerHTML = '<button class="button secondary" data-action="cancel-github-login">取消登录</button>';
  }
  session.flow = flow;
  session.timer = setTimeout(() => requestLoginFlow(session, 'GET'), 1500);
}

function startGithubLogin() {
  const session = store.loginSession;
  if (!ownsLoginDrawer(session) || session.revision) return;
  session.revision = 0;
  elements.drawerFooter.innerHTML = '<button class="button" disabled>启动中…</button>';
  requestLoginFlow(session, 'POST');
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
  elements.drawerLayer.hidden = true;
  elements.drawerBody.innerHTML = '';
  elements.drawerFooter.innerHTML = '';
  document.body.style.overflow = '';
  if (drawerReturnFocus && drawerReturnFocus.isConnected && typeof drawerReturnFocus.focus === 'function') {
    drawerReturnFocus.focus();
  } else {
    elements.page?.focus?.();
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
  const models = (store.models[modelCacheKey(provider, account || undefined)] || []).filter(item =>
    (!item.isDefaultAlias || provider !== 'unified') && modelWires(item).length > 0);
  if (!models.length) {
    elements.drawerBody.innerHTML = emptyState('没有可测试的模型', '当前实时目录未声明 Gateway 已实现的推理协议。', '', true);
    elements.drawerFooter.innerHTML = '<button class="button" data-action="close-drawer">关闭</button>';
    return;
  }
  const model = models.find(item => item.id === selectedModel || (item.catalogModelId || item.id) === selectedModel)
    || preferredModel(models);
  const wires = modelWires(model);
  const preferredWire = wires[0];
  const providerAccounts = provider === 'unified' ? [] : (providerAccountState(provider).accounts || []);
  const wireLabels = [
    ['responses', 'OpenAI Responses (/v1/responses)'],
    ['messages', 'Anthropic Messages (/v1/messages)'],
    ['chat', 'Chat Completions (/v1/chat/completions)'],
    ['embeddings', 'Embedding (/v1/embeddings)'],
    ['images', 'Image Gen (/v1/images/generations)'],
    ['decisions', 'Decision (/v1/decisions)'],
    ['systemone', 'Decision · SystemOne (/v1/systemone)'],
  ];
  elements.drawerBody.innerHTML = `<div class="callout">${icon('info')}<span>测试会发送最小合成请求（Chat / Embedding / Image Gen / Decision），并仅确认上游是否返回有效结果；选择账户仅影响本次测试，不修改供应商默认账户。</span></div>
    <section class="drawer-section" style="margin-top:20px">
      <p class="drawer-section-title">测试目标</p>
      <label class="field"><span class="field-label">接入范围</span>
        <select id="smokeProvider" data-account="${esc(account || '')}">${providerRows.map(item =>
          `<option value="${item.id}" ${item.id === provider ? 'selected' : ''}>${esc(item.name)}</option>`).join('')}</select>
      </label>
      ${providerAccounts.length ? `<label class="field"><span class="field-label">目标账户<small>本次测试精确实例</small></span>
        <select id="smokeAccount">${providerAccounts.map(item => {
          const val = accountValue(item);
          return `<option value="${esc(val)}" ${val === account ? 'selected' : ''}>${esc(item.label || val)}${item.isDefault ? '（默认）' : ''}</option>`;
        }).join('')}</select>
      </label>` : ''}
      <label class="field"><span class="field-label">实时模型<small>精确 ID</small></span>
        <select id="smokeModel">${models.map(item =>
          `<option value="${esc(item.id)}" ${item.id === model?.id ? 'selected' : ''}>${esc(item.display_name || item.id)} — ${esc(item.id)}</option>`).join('')}</select>
        <span class="field-note">模型来自当前账户目录，不创建别名或自动切换供应商。</span>
      </label>
      <label class="field"><span class="field-label">请求协议</span>
        <select id="smokeWire">
          ${wireLabels.map(([id, text]) =>
            `<option value="${id}" ${preferredWire === id ? 'selected' : ''} ${wires.includes(id) ? '' : 'disabled'}>${text}</option>`).join('')}
        </select>
      </label>
    </section>`;
  elements.drawerFooter.innerHTML = `<button class="button secondary" data-action="close-drawer">取消</button>
    <button class="button" data-action="submit-smoke">${icon('bolt')}运行测试</button>`;
}

async function submitSmoke() {
  const provider = document.querySelector('#smokeProvider')?.value;
  const providerAccount = document.querySelector('#smokeAccount')?.value
    || document.querySelector('#smokeProvider')?.dataset.account || '';
  const model = document.querySelector('#smokeModel')?.value;
  const wire = document.querySelector('#smokeWire')?.value;
  if (!provider || !model || !wire) return;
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
    void loadGatewayUsage('24h', true);
    if (store.usageRange !== '24h') void loadGatewayUsage(store.usageRange, true);
    void loadQuota(true);
    const canCodex = wire === 'responses';
    const canClaude = wire === 'messages' && /^claude-/i.test(result.model.split('/').at(-1));
    const targetAttrs = `data-provider="${esc(result.provider)}" data-account="${esc(result.providerAccount || providerAccount)}" data-model="${esc(result.model)}"`;
    elements.drawerBody.innerHTML = `<div class="test-steps">
      ${testStep('实时目录', '已找到所选模型', 'success')}
      ${testStep('原生请求', '请求已完成', 'success')}
      ${testStep('结果判定', '已收到有效响应与完成终态', 'success')}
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
    elements.drawerBody.innerHTML = `<div class="test-steps">
      ${testStep('实时目录', isPrecheck ? '目录预检未通过（未发送推理请求）' : '模型目录已执行校验', isPrecheck ? '' : 'success')}
      ${testStep('原生请求', isPrecheck ? '未执行推理调用' : '推理请求未通过', '')}
      ${testStep('结果判定', error.requestId ? '失败已写入脱敏诊断' : '本次未产生推理诊断 ID', '')}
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
  closeDrawer();
  store.diagnosticOutcome = 'all';
  store.diagnosticProvider = 'all';
  store.diagnosticAction = 'all';
  store.diagnosticSearch = requestId;
  navigate('diagnostics');
  try {
    const result = await api(`/admin/api/logs?requestId=${encodeURIComponent(requestId)}`);
    store.logs = result.data || [];
    if (store.view === 'diagnostics') {
      const region = document.querySelector('#diagnosticTableRegion');
      if (region) region.innerHTML = renderDiagnosticTable();
    }
    if (result.matched) {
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
  const client = store.snapshot.clients.find(item => item.id === clientId);
  if (!client) return;
  if (!configure) return openClientDetails(client);
  if (clientId === 'vscode') {
    return openVSCodeGuide({ apiType: 'responses', endpoint: `${store.snapshot.gateway.url}/v1/responses` });
  }
  store.clientPreview = null;
  const seq = ++store.drawerSeq;
  await ensureGithubAccounts();
  if (store.drawerSeq !== seq) return;
  const targetProvider = targetOptions.provider && (
    targetOptions.provider === 'unified'
      || store.snapshot.providers.find(item => item.id === targetOptions.provider)?.supported
  ) ? targetOptions.provider : 'unified';
  const targetAccount = targetOptions.account !== undefined
    ? targetOptions.account
    : (targetProvider === 'unified' ? '' : selectedProviderAccount(targetProvider));
  openDrawer({
    eyebrow: clientId === 'codex' ? 'ChatGPT / Codex' : 'Claude Desktop',
    title: '配置本机 Gateway',
    body: `<div class="callout warning">${icon('alert')}<span>将先展示脱敏变更预览，再由你确认仅写入或同时重启；不会泄露本机密钥。</span></div>
      <div class="loading-shell" style="padding-top:20px"><div class="skeleton skeleton-card"></div></div>`,
  });
  await ensureModels(targetProvider, false, targetAccount || undefined);
  if (store.drawerSeq !== seq || elements.drawerLayer.hidden) return;
  if (clientId === 'codex') {
    renderCodexConfiguration(client, targetProvider, targetAccount, targetOptions.model);
  } else {
    renderClaudeConfiguration(client, targetProvider, targetAccount);
  }
}

function accountSelectOptionsForDrawer(provider, selectedAccount) {
  const accounts = providerAccountState(provider).accounts || [];
  return accounts.map(item => {
    const val = accountValue(item);
    return `<option value="${esc(val)}" ${val === selectedAccount ? 'selected' : ''}>${esc(item.label || val)}${item.isDefault ? '（默认）' : ''}</option>`;
  }).join('');
}

function renderCodexConfiguration(client, provider, account = selectedProviderAccount(provider), selectedModel = '') {
  const effectiveAccount = provider === 'unified' ? '' : (account || selectedProviderAccount(provider) || '');
  const models = (store.models[modelCacheKey(provider, effectiveAccount || undefined)] || []).filter(model =>
    (!model.isDefaultAlias || provider !== 'unified')
    && Array.isArray(model.supported_endpoints) && model.supported_endpoints.includes('/responses'));
  const preferred = models.find(item => item.id === selectedModel || (item.catalogModelId || item.id) === selectedModel)
    || (models.length && preferredModel(models));
  const accounts = provider === 'unified' ? [] : (providerAccountState(provider).accounts || []);
  elements.drawerBody.innerHTML = `<div class="callout">${icon('file')}<span>第一步：选择目标供应商、账户与模型，点击「预览变更」查看脱敏写入计划（不改写文件）。</span></div>
    <section class="drawer-section" style="margin-top:20px">
      <p class="drawer-section-title">选择实时模型</p>
      <label class="field"><span class="field-label">供应商</span>
        <select id="configProvider" data-client="codex">${[
          `<option value="unified" ${provider === 'unified' ? 'selected' : ''}>统一 Gateway · 所有账户 / Provider</option>`,
          ...availableProviders().map(item =>
            `<option value="${item.id}" ${item.id === provider ? 'selected' : ''}>${esc(item.name)}</option>`),
        ].join('')}</select>
      </label>
      ${accounts.length ? `<label class="field"><span class="field-label">目标账户<small>仅绑定该客户端，不改供应商默认账户</small></span>
        <select id="configProviderAccount" data-client="codex">${accountSelectOptionsForDrawer(provider, effectiveAccount)}</select>
      </label>` : ''}
      <div class="client-endpoint">${esc(providerEndpoint(provider, effectiveAccount))}</div>
      ${models.length ? `<label class="field"><span class="field-label">Responses 模型</span>
        <select id="configModel">${models.map(model =>
          `<option value="${esc(model.id)}" ${model.id === preferred?.id ? 'selected' : ''}>${esc(model.display_name || model.id)} — ${esc(model.id)}</option>`).join('')}</select>
      </label>` : '<p class="field-note">未找到可用的 Responses 模型，请切换供应商或账户。</p>'}
    </section>
    <div class="callout">${icon('shield')}<span>本机网关密钥会写入私有 Codex 配置；预览与界面均做脱敏处理，不会显示明文密钥。</span></div>`;
  elements.drawerFooter.innerHTML = `<button class="button secondary" data-action="close-drawer">取消</button>
    <button class="button" data-action="preview-client-config" data-client="codex" ${models.length ? '' : 'disabled'}>预览变更</button>`;
}

function renderClaudeConfiguration(client, provider, account = selectedProviderAccount(provider)) {
  const effectiveAccount = provider === 'unified' ? '' : (account || selectedProviderAccount(provider) || '');
  const claudeModels = (store.models[modelCacheKey(provider, effectiveAccount || undefined)] || []).filter(model =>
    (!model.isDefaultAlias || provider !== 'unified')
    && /^claude-/i.test(model.catalogModelId || model.id)
    && Array.isArray(model.supported_endpoints)
    && model.supported_endpoints.includes('/v1/messages'));
  const accounts = provider === 'unified' ? [] : (providerAccountState(provider).accounts || []);
  elements.drawerBody.innerHTML = `<div class="callout">${icon('file')}<span>第一步：选择目标供应商与账户，点击「预览变更」查看将新增的 Claude-3p 独立 profile（不改写文件）。</span></div>
    <section class="drawer-section" style="margin-top:20px">
      <p class="drawer-section-title">选择 Gateway 供应商</p>
      <label class="field"><span class="field-label">供应商</span>
        <select id="configProvider" data-client="claude">${[
          `<option value="unified" ${provider === 'unified' ? 'selected' : ''}>统一 Gateway · 所有账户 / Provider</option>`,
          ...availableProviders().map(item =>
            `<option value="${item.id}" ${item.id === provider ? 'selected' : ''}>${esc(item.name)}</option>`),
        ].join('')}</select>
      </label>
      ${accounts.length ? `<label class="field"><span class="field-label">目标账户<small>仅绑定该客户端，不改供应商默认账户</small></span>
        <select id="configProviderAccount" data-client="claude">${accountSelectOptionsForDrawer(provider, effectiveAccount)}</select>
      </label>` : ''}
      <div class="client-endpoint">${provider === 'unified'
        ? esc(store.snapshot.gateway.url)
        : esc(providerEndpoint(provider, effectiveAccount, '/claude'))}</div>
      ${claudeModels.length
        ? `<p class="field-note">已检测到 ${claudeModels.length} 个支持 <code>/v1/messages</code> 的可用 Claude 模型；Claude Desktop 通过 <code>/v1/models</code> 动态发现模型，不承诺固定单一模型 ID。</p>`
        : `<div class="callout error" style="margin-top:12px">${icon('alert')}<span>当前供应商没有支持 Anthropic Messages（<code>/v1/messages</code>）的可用 Claude 模型，无法配置 Claude Desktop / Claude Code。</span></div>`}
    </section>`;
  elements.drawerFooter.innerHTML = `<button class="button secondary" data-action="close-drawer">取消</button>
    <button class="button" data-action="preview-client-config" data-client="claude" ${claudeModels.length ? '' : 'disabled'}>预览变更</button>`;
}

async function previewClientConfig(clientId, explicitTarget = null) {
  const provider = explicitTarget?.provider || document.querySelector('#configProvider')?.value;
  const model = explicitTarget ? explicitTarget.model : (document.querySelector('#configModel')?.value || undefined);
  const providerAccount = explicitTarget
    ? explicitTarget.providerAccount
    : (document.querySelector('#configProviderAccount')?.value || '');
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
    elements.drawerBody.innerHTML = `<div class="result-card error"><span class="result-icon">${icon('x')}</span>
      <h3>无法生成变更预览</h3>
      <p>${esc(error.code || '')} · ${esc(errorMessage(error))}</p>
    </div>`;
    elements.drawerFooter.innerHTML = `<button class="button secondary" data-action="back-client-config" data-client="${esc(clientId)}">返回修改</button>
      <button class="button" data-action="close-drawer">关闭</button>`;
  }
}

function renderClientPreview(plan) {
  const filesHtml = (plan.targetFiles || []).map(file => `
    <div class="drawer-section" style="margin-top:14px">
      <p class="drawer-section-title">${esc(file.action === 'create' ? '新建文件' : '更新文件')} · ${esc(file.path)}${file.backupWillBeCreated ? '（自动备份）' : ''}</p>
      <p class="field-note" style="margin:0 0 8px">${esc(file.summary)}</p>
      ${codeBlock(file.diffPreview)}
    </div>`).join('');
  elements.drawerBody.innerHTML = `
    <div class="callout">${icon('shield')}<span>${esc(plan.compatibilityNote)}</span></div>
    <section class="drawer-section" style="margin-top:16px">
      <dl class="key-value-list">
        ${logDetailRow('目标客户端', plan.client === 'codex' ? 'ChatGPT / Codex' : 'Claude Desktop')}
        ${logDetailRow('供应商', providerName(plan.provider))}
        ${plan.providerAccount ? logDetailRow('账户', plan.providerAccount) : ''}
        ${plan.model ? logDetailRow('绑定模型', plan.model) : ''}
        ${logDetailRow('接入地址', plan.endpoint)}
      </dl>
    </section>
    ${filesHtml}
    <label class="field" style="margin-top:18px">
      <span class="field-label">确认写入</span>
      <span style="display:flex;gap:8px;align-items:flex-start;color:var(--muted);font-size:12px">
        <input id="configConfirmed" type="checkbox" style="width:16px;height:16px">我已核对以上脱敏差异，确认备份原文件并写入配置。</span>
    </label>
    <label class="field" style="margin-top:10px">
      <span style="display:flex;gap:8px;align-items:flex-start;color:var(--muted);font-size:12px">
        <input id="configRestart" type="checkbox" style="width:16px;height:16px">写入后同时重启客户端应用（默认仅写入，不自动重启）。</span>
    </label>`;
  elements.drawerFooter.innerHTML = `
    <button class="button secondary" data-action="back-client-config" data-client="${esc(plan.client)}">返回修改</button>
    <button class="button" data-action="submit-client-config" data-client="${esc(plan.client)}" disabled>仅写入配置</button>`;
}

async function submitClientConfiguration(clientId) {
  if (!document.querySelector('#configConfirmed')?.checked) return;
  const plan = store.clientPreview;
  if (!plan || plan.client !== clientId) return;
  const shouldRestart = Boolean(document.querySelector('#configRestart')?.checked);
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
      restart: shouldRestart,
      expectedHashes: plan.expectedHashes,
      ...(plan.providerAccount
        ? { [plan.provider === 'github' ? 'githubAccount' : 'providerAccount']: plan.providerAccount }
        : {}),
    });
    await loadState({ silent: true });
    const clientName = clientId === 'codex' ? 'ChatGPT / Codex' : 'Claude Desktop';
    elements.drawerBody.innerHTML = `<div class="result-card"><span class="result-icon">${icon('check')}</span>
      <h3>客户端配置已写入</h3>
      <p>${result.backupCreated ? '已保留原配置私有备份。' : ''}${result.restarted
        ? `已重启 ${clientName}，新建会话即可使用。`
        : result.restartSkippedByUser
          ? `已按选择仅写入文件、未自动重启 ${clientName}；你可以稍后手动重启或点击下方按钮立即重启。`
          : `请重启 ${clientName} 并完成一次原生对话验证。`}</p></div>`;
    elements.drawerFooter.innerHTML = `
      ${!result.restarted ? `<button class="button secondary" data-action="restart-client-app" data-client="${esc(clientId)}">现在重启 ${esc(clientName)}</button>` : ''}
      <button class="button" data-action="close-drawer">完成</button>`;
    showToast('客户端配置已写入', clientName);
  } catch (error) {
    const changed = error.code === 'CONFIG_FILE_CHANGED_SINCE_PREVIEW';
    elements.drawerBody.innerHTML = `<div class="result-card error"><span class="result-icon">${icon('x')}</span>
      <h3>${changed ? '配置文件已被外部修改' : '配置未写入'}</h3>
      <p>${esc(error.code || '')} · ${esc(errorMessage(error))}</p></div>`;
    elements.drawerFooter.innerHTML = `
      ${changed ? `<button class="button secondary" data-action="retry-preview-client" data-client="${esc(clientId)}">重新预览最新差异</button>` : ''}
      <button class="button" data-action="close-drawer">关闭</button>`;
  }
}

async function restartClientFromDrawer(clientId) {
  const button = elements.drawerFooter.querySelector('[data-action="restart-client-app"]');
  if (button) {
    button.disabled = true;
    button.classList.add('loading');
    button.innerHTML = `${icon('refresh')}重启中`;
  }
  try {
    const res = await post('/admin/api/clients/restart', { client: clientId, confirm: true });
    const clientName = clientId === 'codex' ? 'ChatGPT / Codex' : 'Claude Desktop';
    showToast(res.restarted ? '客户端已重启' : '未执行自动重启',
      res.restarted ? `${clientName} 已重新启动。` : `${clientName} 需手动重启（${res.reason || '未运行'}）。`);
    closeDrawer();
  } catch (error) {
    showToast('重启失败', errorMessage(error), true);
    if (button) {
      button.disabled = false;
      button.classList.remove('loading');
      button.textContent = '重试重启';
    }
  }
}

function openClientDetails(client) {
  const rows = [
    ['配置状态', clientStatus(client)],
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
      <section class="drawer-section" style="margin-top:20px">
        <dl class="key-value-list">${rows.map(([label, value]) => `<div class="key-value-row"><dt>${esc(label)}</dt><dd>${esc(value || '—')}</dd></div>`).join('')}</dl>
      </section>`,
    footer: `<button class="button" data-action="close-drawer">完成</button>`,
  });
}

function openVSCodeGuide(client) {
  const snippet = `{
  "name": "Local Copilot",
  "vendor": "customendpoint",
  "apiKey": "\${input:chat.lm.secret.<generated-id>}",
  "models": [{
    "id": "<exact-live-model-id>",
    "apiType": "${client.apiType || 'responses'}",
    "url": "${client.endpoint}"
  }]
}`;
  openDrawer({
    eyebrow: 'VS Code Copilot',
    title: '使用原生 Secret Storage',
    body: `<div class="callout warning">${icon('alert')}<span>不要把 Gateway 密钥写成普通 JSON 字符串，也不要伪造 <code>\${input:...}</code> 引用。</span></div>
      <section class="drawer-section" style="margin-top:20px">
        <p class="drawer-section-title">推荐步骤</p>
        <ol style="margin:0;padding-left:18px;color:var(--muted);font-size:12px;line-height:1.8">
          <li>在 VS Code 原生模型配置界面添加 Custom Endpoint。</li>
          <li>让 VS Code 生成 Secret Storage 引用，不复制明文密钥。</li>
          <li>复制统一目录中的完整模型 ID。Responses 模型使用 <code>${esc(client.endpoint)}</code>，Messages 模型使用 <code>${esc(store.snapshot.gateway.url)}/v1/messages</code>，选择对应的 API 类型。</li>
          <li>完成 Agent 会话并确认实际工具调用或生成结果。</li>
        </ol>
      </section>
      <section class="drawer-section">
        <p class="drawer-section-title">结构示例（引用 ID 必须由 VS Code 生成）</p>
        ${codeBlock(snippet)}
      </section>`,
    footer: `<button class="button secondary" data-action="copy-text" data-text="${esc(snippet)}">${icon('copy')}复制示例</button><button class="button" data-action="close-drawer">完成</button>`,
  });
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
          ${logDetailRow('协议', record.wire || '—')}
          ${logDetailRow('阶段', record.phase || '—')}
          ${logDetailRow('HTTP 状态', record.status || '—')}
          ${logDetailRow('结果', outcomeLabel(record.outcome))}
          ${logDetailRow('错误码', record.code || '—')}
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

function logDetailRow(label, value) {
  return `<div class="key-value-row"><dt>${esc(label)}</dt><dd class="mono">${esc(value)}</dd></div>`;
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
  if (action === 'configure-client' || action === 'client-details' || action === 'client-guide') {
    openClientDrawer(button.dataset.client, action !== 'client-details');
  }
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
  if (action === 'close-drawer') closeDrawer();
  if (action === 'submit-smoke') submitSmoke();
  if (action === 'start-github-login') startGithubLogin();
  if (action === 'cancel-github-login') requestLoginFlow(store.loginSession, 'DELETE');
  if (action === 'test-model') {
    const { provider, account, model } = button.dataset;
    closeDrawer();
    openSmokeDrawer({ provider, account, model });
  }
  if (action === 'configure-from-model') {
    const { client, provider, account, model } = button.dataset;
    closeDrawer();
    openClientDrawer(client, true, { provider, account, model });
  }
  if (action === 'open-diagnostic-by-id') {
    openDiagnosticById(button.dataset.requestId);
  }
  if (action === 'preview-client-config') previewClientConfig(button.dataset.client);
  if (action === 'retry-preview-client') {
    const plan = store.clientPreview;
    if (plan) previewClientConfig(button.dataset.client, plan);
  }
  if (action === 'back-client-config') {
    const plan = store.clientPreview;
    const client = store.snapshot.clients.find(item => item.id === button.dataset.client);
    if (client) {
      if (client.id === 'codex') {
        renderCodexConfiguration(client, plan?.provider || 'unified', plan?.providerAccount || '', plan?.model || '');
      } else {
        renderClaudeConfiguration(client, plan?.provider || 'unified', plan?.providerAccount || '');
      }
    }
  }
  if (action === 'submit-client-config') submitClientConfiguration(button.dataset.client);
  if (action === 'restart-client-app') restartClientFromDrawer(button.dataset.client);
  if (action === 'copy-login-code') copyGithubLoginCode();
  if (action === 'copy-text') copyText(button.dataset.text || '');
  if (action === 'copy-current-log') copyText(JSON.stringify(store.currentLog || {}, null, 2));
  if (action === 'go-diagnostics-close') {
    closeDrawer();
    navigate('diagnostics');
  }
}

function bindEvents() {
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
  for (const type of ['click', 'focusin']) {
    document.addEventListener(type, event => {
      const menu = elements.page.querySelector('.connection-more[open]');
      if (menu && !menu.contains(event.target)) menu.open = false;
    });
  }
  elements.page.addEventListener('keydown', event => {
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
  elements.page.addEventListener('input', event => {
    if (event.target.id === 'modelSearch') {
      store.modelSearch = event.target.value;
      document.querySelector('#modelTableRegion').innerHTML = renderModelTable();
    }
    if (event.target.id === 'diagnosticSearch') {
      store.diagnosticSearch = event.target.value;
      document.querySelector('#diagnosticTableRegion').innerHTML = renderDiagnosticTable();
    }
  });
  elements.page.addEventListener('change', event => {
    if (event.target.id === 'trendModel') {
      store.trendModel = event.target.value;
      ensureOverviewUsage();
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
    if (event.target.id === 'configConfirmed') {
      const button = elements.drawerFooter.querySelector('[data-action="submit-client-config"]');
      if (button) button.disabled = !event.target.checked;
    }
    if (event.target.id === 'configRestart') {
      const button = elements.drawerFooter.querySelector('[data-action="submit-client-config"]');
      if (button) button.textContent = event.target.checked ? '写入并重启' : '仅写入配置';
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
    if (event.target.id === 'configProvider') {
      const client = event.target.dataset.client
        || elements.drawerFooter.querySelector('[data-action="preview-client-config"]')?.dataset.client;
      const provider = event.target.value;
      const account = provider === 'unified' ? '' : (selectedProviderAccount(provider) || '');
      if (client === 'codex' || client === 'claude') {
        const seq = ++store.drawerSeq;
        elements.drawerBody.innerHTML = '<div class="loading-shell"><div class="skeleton skeleton-card"></div></div>';
        elements.drawerFooter.innerHTML = '';
        await ensureModels(provider, false, account || undefined);
        if (store.drawerSeq !== seq || elements.drawerLayer.hidden) return;
        const target = store.snapshot.clients.find(item => item.id === client);
        if (client === 'codex') renderCodexConfiguration(target, provider, account);
        else renderClaudeConfiguration(target, provider, account);
      }
    }
    if (event.target.id === 'configProviderAccount' || event.target.id === 'configGithubAccount') {
      const account = event.target.value;
      const client = event.target.dataset.client
        || elements.drawerFooter.querySelector('[data-action="preview-client-config"]')?.dataset.client;
      const provider = document.querySelector('#configProvider')?.value || 'github';
      const seq = ++store.drawerSeq;
      await ensureModels(provider, false, account);
      if (store.drawerSeq !== seq || elements.drawerLayer.hidden) return;
      const target = store.snapshot.clients.find(item => item.id === client);
      if (client === 'codex') renderCodexConfiguration(target, provider, account);
      else if (client === 'claude') renderClaudeConfiguration(target, provider, account);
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
    if (store.view === 'usage') ensureUsagePage();
    if (store.view === 'overview') ensureOverviewUsage();
    if (store.view === 'connections') ensureGithubAccounts();
    if (store.view === 'clients') ensureGithubAccounts();
  });
  window.addEventListener('keydown', event => {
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
      closeDrawer();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = [...elements.drawerLayer.querySelectorAll(
      'button:not(:disabled), input:not(:disabled), select:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])',
    )].filter(element => element.offsetParent !== null);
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
    if (store.view === 'clients') ensureGithubAccounts();
  });
  clearInterval(refreshTimer);
  refreshTimer = setInterval(() => {
    if (!pauseRefresh()) loadState({ silent: true, automatic: true });
  }, 30_000);
}

init();
