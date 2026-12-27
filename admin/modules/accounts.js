import {
  ERROR_LABELS,
  codeBlock,
  emptyState,
  esc,
  icon,
  outcomeLabel,
  relativeTime,
} from './format.js';

export function zhipuKeyDrawer(provider, account) {
  return {
    eyebrow: '智谱开放平台',
    title: account ? `更新智谱 API Key · ${account}` : '添加智谱 GLM',
    body: `<form id="provider-key-form" class="drawer-section">
      <label class="field"><span class="field-label">智谱 API Key</span>
        <input type="password" required autocomplete="off" spellcheck="false">
      </label>
      <p><a href="${esc(provider.loginUrl)}" target="_blank" rel="noopener noreferrer">如何获取 API Key ↗</a></p>
      <p class="field-note">使用编程套餐时，请粘贴套餐页面生成的密钥，仅用于智谱指定工具。标准 API 密钥按量或按资源包计费。</p>
      <p class="field-note">密钥保存在本机私有文件中，不写入客户端。保存不发送推理请求。</p>
      <p class="callout error" data-key-error role="alert" hidden></p>
    </form>`,
    footer: `<button class="button secondary" data-action="close-drawer">取消</button>
      <button class="button" type="submit" form="provider-key-form">保存密钥</button>`,
  };
}

export function zhipuGuide(account, base) {
  return {
    eyebrow: `智谱 GLM · ${account.label}`,
    title: '接入说明',
    body: `<section class="drawer-section">
        <h3>Codex / Codex CLI</h3>
        <p>在「客户端接入」配置 Codex 或 Codex CLI。统一 Gateway 使用 <code>zhipu/${esc(account.id)}/glm-5.4</code>；如统一目录不完整，选择「智谱 GLM · ${esc(account.label)}」，使用 <code>glm-5.4</code>。</p>
      </section>
      <section class="drawer-section">
        <h3>Claude Code</h3>
        <p>将 <code>ANTHROPIC_BASE_URL</code> 设为下方地址，不加 <code>/v1</code>。将 <code>ANTHROPIC_AUTH_TOKEN</code> 设为本机数据目录中 <code>proxy.key</code> 的内容。</p>
        ${codeBlock(base)}
        <p>重新启动 Claude Code，输入 <code>/model glm-5.4</code> 切换模型。</p>
      </section>
      <section class="drawer-section">
        <h3>其他兼容工具</h3>
        <p>使用 Chat Completions，Base URL 填下方地址，API Key 填本机 <code>proxy.key</code> 的内容，模型填 <code>glm-5.4</code>。</p>
        ${codeBlock(`${base}/v1`)}
        <p class="field-note">仅向可信的本机客户端提供本机密钥，不要填写智谱密钥。</p>
      </section>`,
    footer: '<button class="button" data-action="close-drawer">完成</button>',
  };
}

export function accountStatus(account) {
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
    || errors.some(code => ['GITHUB_LOGIN_REQUIRED', 'M365_LOGIN_REQUIRED', 'M365_AUTH_FAILED', 'AGNES_LOGIN_REQUIRED', 'INVALID_PROVIDER_TOKEN'].includes(code))) {
    return '需要重新认证';
  }
  if (errors.some(code => /429|RATE_LIMIT/i.test(String(code || '')))) return '请求受限';
  if (errors.includes('COPILOT_FEATURE_NOT_AUTHORIZED')) return '策略受限';
  if (catalog?.stale) return '目录陈旧';
  if (errors.some(Boolean) || (inference && inference.outcome !== 'success')) return '连接失败';
  if (inference?.outcome === 'success') return '可用';
  return catalog ? '已连接' : '待验证';
}

export function apiKeyLoginForm(url, account) {
  return {
    body: `<form id="apiKeyLogin" autocomplete="off">
      ${account ? `<p>将替换 <strong>${esc(account)}</strong> 的密钥，已连接的客户端仍使用原地址。</p>` : ''}
      <p>登录 <a href="${esc(url)}" target="_blank" rel="noopener noreferrer">Agnes 开发者控制台 ↗</a>，在「API Key」中创建并复制密钥。</p>
      <label class="field">
        <span class="field-label">Agnes API Key</span>
        <input type="password" required autocomplete="off" spellcheck="false" placeholder="粘贴 API Key">
      </label>
      <p class="field-note">仅查询模型目录，不发起推理。验证成功后，密钥将保存在本机系统凭据库中。</p>
      <p role="alert" class="callout error" hidden></p>
    </form>`,
    footer: `<button class="button secondary" data-action="close-drawer">取消</button>
      <button class="button" type="submit" form="apiKeyLogin">验证并保存</button>`,
  };
}

export function accountSummaryFromProviders(providers, { providerName, accountValue }) {
  const accounts = providers.flatMap(provider => provider.accounts.map(account => ({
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

export function renderProviderAccountsView({
  providers,
  unassigned,
  gatewayUrl,
  loadingModels,
  accountValue,
  providerEndpoint,
  providerLogo,
  modelCacheKey,
}) {
  const rows = providers.flatMap(provider =>
    provider.accounts.map(account => {
      const accountId = accountValue(account);
      const accountUrl = providerEndpoint(provider.id, accountId);
      const label = account.label || account.login || account.id;
      const { auth, catalog, inference } = account;
      const status = accountStatus(account);
      const ready = provider.supported && status !== '需要重新认证';
      const multiple = provider.accounts.length > 1;
      const busy = loadingModels.has(modelCacheKey(provider.id, accountId));
      const target = `data-provider="${esc(provider.id)}" data-account="${esc(accountId)}"`;
      const apiKey = provider.kind === 'api-key';
      const authText = apiKey
        ? (provider.id === 'zhipu' ? '密钥已保存' : status === '需要重新认证' ? '请更新密钥' : '使用 API Key')
        : auth?.state === 'ready' || !auth ? '身份正常' : '需重新认证';
      const catalogText = provider.id === 'zhipu' && !catalog?.error ? '内置模型目录' : !catalog ? '目录未检查'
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
            <span title="${esc(ERROR_LABELS[inference?.error] || inference?.error || relativeTime(inference?.checkedAt))}">${esc(inferenceText)}${inference ? ` · ${inference.requestSource === 'admin' ? '控制台' : inference.requestSource === 'client' ? '客户端' : '未知来源'}` : ''}</span>
            ${inference?.requestId ? `<button class="panel-link" data-action="open-diagnostic-by-id" data-request-id="${esc(inference.requestId)}">查看诊断</button>` : ''}
          </div>
        </div>
        <div class="connection-actions">
          <button class="button small secondary" data-action="copy-text" data-text="${esc(accountUrl)}" title="${esc(accountUrl)}">${icon('copy')}复制地址</button>
          <button class="button small" data-action="open-provider-test" ${target} ${!ready || busy ? 'disabled' : ''}>${icon('bolt')}${busy ? '检查中…' : '测试推理'}</button>
          <details class="connection-more" name="connection-actions">
            <summary aria-label="${esc(label)} 的更多操作" title="更多操作">•••</summary>
            <div>
              <button data-action="refresh-provider" ${target} ${!ready || busy ? 'disabled' : ''}>刷新目录</button>
              <button data-action="account-models" ${target}>查看模型</button>
              ${apiKey ? `<button data-action="zhipu-guide" ${target}>接入说明</button>` : ''}
              <button data-action="account-usage" ${target}>查看用量</button>
              ${(multiple || apiKey) && !account.isDefault ? `<button data-action="set-default-provider-account" ${target}>设为默认</button>` : ''}
              <button data-action="account-reauth" ${target} ${provider.supported ? '' : 'disabled'}>更新认证</button>
              <hr class="connection-more-sep">
              <button class="danger" data-action="account-remove" ${target} ${provider.supported ? '' : 'disabled'}>删除账户</button>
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
      <code>${esc(gatewayUrl)}/v1</code>
      <button class="button small secondary" data-action="copy-text" data-text="${esc(`${gatewayUrl}/v1`)}">${icon('copy')}复制统一地址</button>
    </div></section>
    ${unassignedRows}
  </div>`;
}

export function renderHealthAnalysisPanel(health) {
  if (!health) return '';
  const windowDesc = `近 ${health.windowMinutes} 分钟 · 每账户至少 ${health.minSamples} 次推理 · 本机准入拒绝 ${health.localRejections ?? 0} 次`;
  if (!health.findings?.length) {
    const label = health.status === 'insufficient_data'
      ? `近期样本不足（当前 ${health.evaluatedRequests} 次推理），未触发异常告警。`
      : `近 ${health.windowMinutes} 分钟内运行健康（已评估 ${health.evaluatedRequests} 次推理）。`;
    return `<section class="panel home-section">
      <header class="panel-header"><h2>运行健康分析</h2><span class="status-badge connected">${health.status === 'insufficient_data' ? '样本观察中' : '运行正常'}</span></header>
      <div class="panel-body"><p style="margin:0;color:var(--muted);font-size:13px">${esc(label)} ${esc(windowDesc)}</p></div>
    </section>`;
  }
  const items = health.findings.map(item => `
    <div style="padding:12px 16px;border-top:1px solid var(--line);display:flex;flex-wrap:wrap;justify-content:space-between;gap:10px;align-items:flex-start">
      <div style="min-width:0;flex:1 1 260px">
        <strong style="font-size:14px">${esc(item.title)}</strong>
        <p style="margin:4px 0;font-size:13px;color:var(--ink)">${esc(item.explanation)}</p>
        ${item.evidence?.protocol ? `<small>最近失败：${esc([item.evidence.model, item.evidence.protocol, item.evidence.phase, item.evidence.requestSource].filter(Boolean).join(' · '))}</small>` : ''}
        <small style="display:block;color:var(--muted)">建议：${esc(item.suggestion)}</small>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        ${item.evidence?.latestRequestId ? `<button class="button small secondary" data-action="open-diagnostic-by-id" data-request-id="${esc(item.evidence.latestRequestId)}">查看证据</button>` : ''}
        ${item.provider && item.account ? `<button class="button small secondary" data-action="refresh-provider" data-provider="${esc(item.provider)}" data-account="${esc(item.account)}">${icon('refresh')}刷新目录</button>` : ''}
      </div>
    </div>`).join('');
  return `<section class="panel home-section">
    <header class="panel-header"><h2>运行健康分析 · ${health.findings.length} 项发现</h2><small style="color:var(--muted)">${esc(windowDesc)}</small></header>
    <div>${items}</div>
  </section>`;
}
