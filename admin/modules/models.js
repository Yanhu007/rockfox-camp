import {
  WIRE_LABELS,
  classifyModelCategory,
  endpointLabel,
  modelCategoryLabel,
  modelProtocolSummary,
  modelSupportedWires,
  supportsClaudeMessages,
  supportsCodexResponses,
  wireForEndpoint,
} from '/admin/shared/capabilities.mjs';
import {
  capabilityLabel,
  emptyState,
  esc,
  formatBytes,
  formatTime,
  icon,
  logDetailRow,
  modelLimit,
  relativeTime,
  ERROR_LABELS,
} from './format.js';

export function preferredModel(models) {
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
  return models.find(supportsCodexResponses) || models[0];
}

export function smokeFormParts({ provider, selectedModel, providerRows, account, accountValue, catalog, providerAccounts }) {
  const models = catalog.filter(item =>
    (!item.isDefaultAlias || provider !== 'unified') && modelSupportedWires(item).length);
  const model = selectedModel ? models.find(item => item.id === selectedModel) : preferredModel(models);
  if (!model || (account && !providerAccounts.some(item => accountValue(item) === account))) {
    return {
      body: emptyState(selectedModel || account ? '所选目标已不可用' : '没有可测试的模型',
        '请刷新目录并重新选择账户与模型。', '', true),
      footer: '<button class="button" data-action="close-drawer">关闭</button>',
    };
  }
  const wires = modelSupportedWires(model);
  const body = `<div class="callout">${icon('info')}<span>测试发送最小合成请求，可能消耗额度。选择账户只影响本次测试。</span></div>
    <section class="drawer-section" style="margin-top:20px">
      <p class="drawer-section-title">测试目标</p>
      <label class="field"><span class="field-label">接入范围</span>
        <select id="smokeProvider" data-account="${esc(account || '')}">${providerRows.map(item =>
          `<option value="${esc(item.id)}" ${item.id === provider ? 'selected' : ''}>${esc(item.name)}</option>`).join('')}</select>
      </label>
      ${providerAccounts.length ? `<label class="field"><span class="field-label">目标账户<small>本次测试精确实例</small></span>
        <select id="smokeAccount">${providerAccounts.map(item => {
          const val = accountValue(item);
          return `<option value="${esc(val)}" ${val === account ? 'selected' : ''}>${esc(item.label || val)}${item.isDefault ? '（默认）' : ''}</option>`;
        }).join('')}</select>
      </label>` : ''}
      <label class="field"><span class="field-label">实时模型<small>精确 ID</small></span>
        <select id="smokeModel">${models.map(item =>
          `<option value="${esc(item.id)}" ${item.id === model.id ? 'selected' : ''}>${esc(item.display_name || item.id)} — ${esc(item.id)}</option>`).join('')}</select>
        <span class="field-note">模型来自当前账户目录，不创建别名或自动切换供应商。</span>
      </label>
      <label class="field"><span class="field-label">请求协议</span>
        <select id="smokeWire">${WIRE_LABELS.map(([id, text]) =>
          `<option value="${id}" ${wires[0] === id ? 'selected' : ''} ${wires.includes(id) ? '' : 'disabled'}>${text}</option>`).join('')}</select>
      </label>
    </section>`;
  const footer = `<button class="button secondary" data-action="close-drawer">取消</button>
    <button class="button" data-action="submit-smoke">${icon('bolt')}运行测试</button>`;
  return { body, footer };
}

export function filterModels(models, { search, categories, wireFilter }) {
  const query = String(search || '').trim().toLowerCase();
  return models.filter(model => {
    const category = model?.category || classifyModelCategory(model);
    if (!categories.has(category)) return false;
    const text = [
      model.id,
      model.display_name,
      model.name,
      model.groupLabel,
      modelCategoryLabel(category),
    ].join(' ').toLowerCase();
    return text.includes(query) && (wireFilter === 'all'
      || modelSupportedWires(model).includes(wireFilter));
  });
}

export function renderCatalogRow(model, { selectedProvider, selectedAccount }) {
  const category = model?.category || classifyModelCategory(model);
  const wires = modelSupportedWires(model);
  const protocolText = modelProtocolSummary(model, category);
  const id = esc(model.id);
  const name = model.display_name || model.name || model.catalogModelId;
  const exactProvider = selectedProvider === 'unified'
    ? (model.provider || 'unified')
    : selectedProvider;
  const exactAccount = model.providerAccount || model.githubAccount
    || (exactProvider === 'unified' ? '' : selectedAccount || '');
  const exactModelId = selectedProvider === 'unified'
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

export function renderModelTableContent({
  loading,
  models,
  provider,
  selectedProvider,
  selectedAccount,
  catalogResult,
  collapsedGroups,
  search,
  categories,
  wireFilter,
  layout,
  providerName,
}) {
  if (loading) {
    return '<div class="loading-shell" style="padding:28px"><div class="skeleton skeleton-card"></div></div>';
  }
  if (selectedProvider !== 'unified' && !provider?.supported) {
    return emptyState('当前平台不支持该供应商', provider?.platformNote || '');
  }
  if (!models) {
    return emptyState('尚未读取实时模型目录', '模型名称与协议会随当前账户授权实时变化。',
      `<button class="button small" data-action="refresh-provider" data-provider="${esc(selectedProvider)}">${icon('refresh')}读取实时目录</button>`);
  }
  const unified = selectedProvider === 'unified';
  const catalog = unified ? models.filter(model => !model.isDefaultAlias) : models;
  const filtered = filterModels(catalog, { search, categories, wireFilter });
  const groups = new Map();
  for (const model of filtered) {
    const key = unified ? model.group || model.provider : selectedProvider;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(model);
  }
  const count = new Set(filtered.map(model => model.catalogModelId || model.id)).size;
  const tables = [...groups.values()].map(rows => {
    const first = rows[0];
    const label = first.groupLabel || first.group || providerName(first.provider || selectedProvider);
    const table = `<table aria-label="${esc(label)}">
      <thead><tr><th>模型</th><th>类别</th><th>协议 / 端点</th><th>操作</th></tr></thead>
      <tbody>${rows.map(row => renderCatalogRow(row, { selectedProvider, selectedAccount })).join('')}</tbody>
    </table>`;
    const group = first.group || first.provider;
    return unified ? `<details class="catalog-group" data-group="${esc(group)}" ${collapsedGroups?.has(group) ? '' : 'open'}>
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
  <div class="catalog-results" data-layout="${esc(layout)}">${tables ||
    emptyState('没有匹配的模型', '调整搜索关键词或协议筛选。', '', true)}</div>`;
}

export function renderModelDrawerParts({ model, provider, usage, account, exactModelId, providerName }) {
  const capabilities = model.capabilities || {};
  const limits = capabilities.limits || {};
  const vision = limits.vision || {};
  const supports = Object.entries(capabilities.supports || {})
    .filter(([, value]) => value === true || (Array.isArray(value) && value.length))
    .map(([name, value]) => ({
      name: capabilityLabel(name),
      value: Array.isArray(value) ? value.join(' / ') : null,
    }));
  const endpoints = Array.isArray(model.supported_endpoints) ? model.supported_endpoints : [];
  const stats = usage?.byModel?.find(item =>
    (provider !== 'unified' ? item.provider === provider : item.provider === model.provider)
    && item.model === (model.catalogModelId || model.id)
    && (!model.providerAccount || item.providerAccount === model.providerAccount)
    && (!model.githubAccount || item.githubAccount === model.githubAccount));
  const policyState = model.policy?.state || '未声明';
  const declaredEndpoints = [...endpoints];
  const wires = modelSupportedWires(model);
  if (wires.includes('embeddings') && !declaredEndpoints.some(ep => ep === '/embeddings' || ep === '/v1/embeddings')) {
    declaredEndpoints.push('/v1/embeddings');
  } else if (wires.includes('images') && !declaredEndpoints.includes('/v1/images/generations')) {
    declaredEndpoints.push('/v1/images/generations');
  }
  const endpointRows = declaredEndpoints.map(endpoint => ({
    endpoint,
    status: wireForEndpoint(endpoint) ? 'Gateway 已实现'
      : endpoint === 'ws:/responses' ? '上游 WebSocket 声明 · Gateway 未代理'
        : '目录声明 · 当前未使用',
  }));
  const body = `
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
  const canCodex = supportsCodexResponses(model);
  const canClaude = supportsClaudeMessages(model);
  const targetAttrs = `data-provider="${esc(provider)}" data-account="${esc(account)}" data-model="${esc(exactModelId)}"`;
  const footer = `
    <button class="button secondary" data-action="copy-text" data-text="${esc(model.id)}">${icon('copy')}复制模型 ID</button>
    ${canCodex ? `<button class="button secondary" data-action="configure-from-model" data-client="codex" ${targetAttrs}>配置 Codex</button>` : ''}
    ${canClaude ? `<button class="button secondary" data-action="configure-from-model" data-client="claude" ${targetAttrs}>配置 Claude</button>` : ''}
    <button class="button" data-action="test-model" ${targetAttrs} ${wires.length ? '' : 'disabled'}>${icon('bolt')}测试推理</button>`;
  return { body, footer };
}

export function renderModelComparisonDrawer({
  instances,
  leftKey,
  rightKey,
  leftModels,
  rightModels,
}) {
  const options = selected => instances.map(item =>
    `<option value="${esc(item.key)}" ${item.key === selected ? 'selected' : ''}>${esc(item.label)}</option>`).join('');
  const leftInst = instances.find(item => item.key === leftKey);
  const rightInst = instances.find(item => item.key === rightKey);
  const uncertain = !leftModels || !rightModels || leftInst?.uncertain || rightInst?.uncertain;
  const byId = list => new Map((list || []).map(item => [item.catalogModelId || item.id, item]));
  const mapA = byId(leftModels);
  const mapB = byId(rightModels);
  const allIds = [...new Set([...mapA.keys(), ...mapB.keys()])].sort();
  const fmtLimit = value => Number.isFinite(value) ? Number(value).toLocaleString('zh-CN') : '未知';
  const fmtModel = model => {
    if (!model) return uncertain ? '未知' : '未提供';
    const wires = modelSupportedWires(model).join(', ') || '无已实现协议';
    const ctx = fmtLimit(model.capabilities?.limits?.max_context_window_tokens);
    const out = fmtLimit(model.capabilities?.limits?.max_output_tokens);
    return `${wires} · ctx ${ctx} / out ${out}`;
  };
  const common = allIds.filter(id => mapA.has(id) && mapB.has(id));
  const onlyA = allIds.filter(id => mapA.has(id) && !mapB.has(id));
  const onlyB = allIds.filter(id => !mapA.has(id) && mapB.has(id));
  const rows = allIds.map(id => {
    const a = mapA.get(id);
    const b = mapB.get(id);
    const tag = uncertain ? '待核对' : a && b ? '共有' : a ? '仅左侧' : '仅右侧';
    return `<tr>
      <td><div class="mono">${esc(id)}</div><small>${esc(tag)}</small></td>
      <td>${esc(fmtModel(a))}</td>
      <td>${esc(fmtModel(b))}</td>
    </tr>`;
  }).join('');

  return `<div class="callout">${icon('info')}<span>只读对比两个账户实例的实时模型目录、协议与上下文上限；不会切换默认账户，也不会发起任何推理请求。缺失信息均标注「未知」。</span></div>
    <section class="drawer-section" style="margin-top:16px">
      <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px">
        <label class="field"><span class="field-label">实例 A</span><select id="compareLeft">${options(leftKey)}</select></label>
        <label class="field"><span class="field-label">实例 B</span><select id="compareRight">${options(rightKey)}</select></label>
      </div>
      <dl class="key-value-list" style="margin-top:12px">
        ${logDetailRow('实例 A 状态 / 模型数', `${leftInst?.status || '未知'} · ${leftModels ? leftModels.length : '未知'}`)}
        ${logDetailRow('实例 B 状态 / 模型数', `${rightInst?.status || '未知'} · ${rightModels ? rightModels.length : '未知'}`)}
        ${logDetailRow('A 目录上次成功 / 额度来源', `${formatTime(leftInst?.lastSuccessAt, true)} · ${leftInst?.quotaSource || '未知'}`)}
        ${logDetailRow('B 目录上次成功 / 额度来源', `${formatTime(rightInst?.lastSuccessAt, true)} · ${rightInst?.quotaSource || '未知'}`)}
        ${logDetailRow('共有 / 仅 A / 仅 B', uncertain ? '目录不完整或陈旧，差异未知' : `${common.length} / ${onlyA.length} / ${onlyB.length}`)}
      </dl>
    </section>
    <section class="drawer-section" style="margin-top:16px">
      <p class="drawer-section-title">模型能力对比（${allIds.length} 项）</p>
      ${rows ? `<div class="table-wrap"><table class="data-table">
        <thead><tr><th>模型 ID</th><th>${esc(leftInst?.shortLabel || '实例 A')}</th><th>${esc(rightInst?.shortLabel || '实例 B')}</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>` : emptyState('暂无可对比的模型目录', '请先为所选账户刷新实时目录。', '', true)}
    </section>`;
}
