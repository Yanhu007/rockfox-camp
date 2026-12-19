import {
  codeBlock,
  emptyState,
  errorMessage,
  esc,
  formatBytes,
  formatTime,
  icon,
  logDetailRow,
} from './format.js';

export function clientModelPicker(id, label, items, value, { emptyLabel, required = false } = {}) {
  const groups = new Map();
  for (const item of items) {
    const model = typeof item === 'string' ? { id: item } : item;
    const parts = model.id.split('/');
    const source = model.groupLabel || (parts.length === 3 ? `${parts[0]} · ${parts[1]}` : '当前账户');
    const name = model.display_name || model.name || model.catalogModelId || parts.at(-1);
    if (!groups.has(source)) groups.set(source, []);
    groups.get(source).push(`<option value="${esc(model.id)}" ${model.id === value ? 'selected' : ''}>${esc(name)}</option>`);
  }
  const options = [...groups].map(([name, rows]) => `<optgroup label="${esc(name)}">${rows.join('')}</optgroup>`).join('');
  return `<div class="field client-picker"><label class="field-label" for="${id}">${esc(label)}</label>
    ${items.length > 1 ? `<input type="search" data-model-filter="${id}" aria-label="搜索${esc(label)}" placeholder="搜索模型、供应商或账户">` : ''}
    <select id="${id}">
      ${required ? '<option disabled selected value="">请选择可用模型</option>' : ''}
      ${emptyLabel ? `<option value="" ${value == null && !required ? 'selected' : ''}>${esc(emptyLabel)}</option>` : ''}
      ${options}
    </select>
    <small class="field-note" aria-live="polite">${esc(value || emptyLabel || '')}</small></div>`;
}

// Rebuild option groups instead of relying on hidden options in native WebKit menus.
export function filterClientModels(input) {
  const select = document.getElementById(input.dataset.modelFilter);
  const selected = select.value;
  const query = input.value.trim().toLowerCase();
  input.sourceGroups ??= [...select.querySelectorAll('optgroup')];
  select.querySelectorAll('optgroup').forEach(group => group.remove());
  let matches = 0;
  for (const source of input.sourceGroups) {
    const group = source.cloneNode(false);
    for (const option of source.children) {
      const match = `${source.label} ${option.textContent} ${option.value}`.toLowerCase().includes(query);
      if (match) matches++;
      if (match || option.value === selected) group.append(option.cloneNode(true));
    }
    if (group.children.length) select.append(group);
  }
  select.value = selected;
  select.nextElementSibling.textContent = `${query ? `${matches} 个匹配 · ` : ''}当前：${selected || select.selectedOptions[0]?.textContent || '未选择'}`;
}

export function clientEntries({ clients, antigravity, storage }) {
  return [...clients, ...antigravity.map(({ client, saved, error }) => ({
    id: `antigravity-${client}`,
    name: `Google Antigravity ${client === 'app' ? 'App' : 'CLI'}`,
    sessionClient: client,
    actions: ['configure', 'preview'],
    status: error ? 'error' : saved ? 'configured' : 'not_configured',
    error,
    provider: saved?.provider,
    providerAccount: saved?.account,
    model: saved && (saved.model || '全部兼容的 Gemini'),
    path: `${storage.stateDirectory}/antigravity-${client}.json`,
  }))];
}

export function renderClientRows(entries, providerName) {
  return entries.map(client => {
    const id = esc(client.id);
    const guide = client.actions.includes('guide');
    const logo = id.startsWith('antigravity-') ? 'antigravity' : id;
    const { installation, lastCall } = client;
    const missing = installation.status === 'missing';
    const available = installation.status === 'installed';
    const pendingRestart = available && installation.running && client.restartRequired && !client.issue && !client.launchError;
    const run = client.sessionClient === 'cli' ? 'session' : pendingRestart ? 'restart' : installation.running ? 'open' : 'start';
    const runLabel = missing ? '安装' : client.launchError && run !== 'open' ? '重试启动'
      : { open: '打开', restart: '重启', start: '启动', session: '新建会话' }[run];
    const attention = !available && installation.status !== 'unknown' ? client.installationLabel
      : client.issue ? (client.issue === 'MODEL_NOT_FOUND' ? '模型不可用' : '需检查')
        : client.launchError ? '启动失败' : pendingRestart ? '待重启' : '';
    const state = attention ? 'attention'
      : client.status !== 'configured' ? client.status
        : lastCall ? (lastCall.outcome === 'success' ? 'success' : 'failed') : 'configured';
    const label = { attention, success: '近期调用成功', failed: '近期调用异常' }[state] || clientStatus(client);
    const metadata = [client.installationLabel, available && installation.running != null
      ? (installation.running ? '运行中' : '未运行') : '',
    client.modelCount != null && `当前可用 ${client.modelCount} 个模型`,
    client.launchError && `上次启动失败：${errorMessage({ code: client.launchError })}`,
    client.health?.requests > 0 && `${client.health.requests} 次 · 成功率 ${client.health.successRate}%`,
    lastCall && `最近调用 ${formatTime(lastCall.timestamp)}`,
    client.attributed === false && '未使用专用密钥'].filter(Boolean);
    return `<section class="client-quick-row" data-client="${id}">
      <span class="client-logo">${icon(`client-${logo}`)}</span>
      <div class="client-config-title"><h2>${esc(client.name)}</h2>
        <p>${esc(clientDescription(client, providerName))}</p>
        <p class="client-meta">${esc(metadata.join(' · '))}</p></div>
      <span class="client-state" data-state="${esc(state)}">${esc(label)}</span>
      <div class="client-quick-actions">
        <button class="button small" data-action="${missing ? 'hub-resume' : pendingRestart ? 'client-restart' : 'client-run'}" data-run="${run}" data-client="${id}"
          ${missing || (available && (run === 'open' || (client.status === 'configured' && !client.issue))) ? '' : 'disabled'}>${runLabel}</button>
        <button class="button small secondary" data-action="${guide ? 'client-guide' : 'configure-client'}" data-client="${id}">${guide ? '配置指引' : '配置'}</button>
        <details class="connection-more" name="client-actions">
          <summary aria-label="${esc(client.name)} 的更多操作" title="更多操作">•••</summary>
          <div>
            ${pendingRestart ? `<button data-action="client-run" data-run="open" data-client="${id}">打开</button>` : ''}
            <button data-action="client-details" data-client="${id}">查看详情</button>
            ${(attention && !pendingRestart) || client.status !== 'configured' || client.attributed === false
              ? `<button data-action="hub-repair" data-client="${id}">检查并修复</button>` : ''}
            <button data-action="client-diagnostics" data-request-id="${esc(lastCall?.id)}">${lastCall ? '查看本次诊断' : '查看请求诊断'}</button>
            ${guide ? '' : `<button data-action="open-client-backups" data-client="${id}">备份恢复</button>`}
            <hr class="connection-more-sep">
            <button class="danger" data-action="client-remove" data-client="${id}">从列表移除</button>
          </div>
        </details>
      </div>
    </section>`;
  }).join('');
}

export function antigravityGuide({ targets, target, plan, loading, error, gateway, model, client, saving }) {
  const app = client === 'app';
  const options = targets.map(item => `<option value="${esc(item.key)}" ${item === target ? 'selected' : ''}>${esc(item.label)}</option>`).join('');
  const intro = `<div class="callout">${icon('info')}<span>仅在 Rockfox 保存路由和 Gemini 选择，不修改 Google 登录或系统证书。网关模式与 Google 登录互斥。</span></div>
    <label class="field"><span class="field-label">路由目标</span>
      <select id="antigravityTarget" ${saving ? 'disabled' : ''}>${target ? '' : '<option value="" disabled selected>请重新选择路由目标</option>'}${options}</select>
      <span class="field-note">${target?.provider === 'unified' ? '按供应商 / 账户 / 模型 ID 区分同名模型。也可指定单个账户。' : '指定账户后，只提供该账户的 Gemini 模型。'}</span>
    </label>`;
  if (!plan) {
    const hint = error || (loading ? '正在检查模型和客户端…' : '请选择路由目标。');
    return { body: `${intro}<p role="status">${esc(hint)}</p>`, footer: '' };
  }
  const choices = plan.choices;
  const selected = choices.find(item => item.model === model);
  const picker = clientModelPicker('antigravityModel', '允许使用的 Gemini 模型',
    choices.map(item => item.model).filter(Boolean), model, {
      required: !selected, emptyLabel: choices.some(item => !item.model) ? `全部 ${choices.length - 1} 个兼容模型` : '',
    });
  const unchanged = plan.previous?.provider === target.provider
    && plan.previous.account === target.account && plan.previous.model === model;
  const hint = plan.issue ? errorMessage({ code: plan.issue }) : plan.running
    ? `App 正在运行。重启会关闭现有窗口，请先保存工作。${unchanged ? '' : '也可以仅保存配置。'}`
    : app ? 'App 独立运行。网关重启期间请求可能失败，服务恢复后可直接重试。' : '在新终端启动 agy，不关闭或重启已有会话。';
  const args = `--port ${new URL(gateway.url).port} --provider ${target.provider}`
    + (target.account ? ` --account ${target.account}` : '')
    + (model ? ` --model ${model}` : '');
  const manual = selected ? `<details><summary>手动启动命令</summary><p class="field-note">在 Rockfox 安装目录运行，保持终端开启。${app ? '请先完全退出 App。' : ''}</p>
    ${codeBlock(`node cli.mjs antigravity --client ${client} ${args}${app ? '' : ' -- --no-server'}`)}</details>` : '';
  const body = `${intro}${picker}
    <div class="callout ${plan.running || plan.issue ? 'warning' : ''}">${icon('info')}<span>${esc(hint)}</span></div>
    ${error ? `<p role="alert">${esc(error)}</p>` : ''}${manual}`;
  const launchLabel = unchanged
    ? (plan.running ? '重启 App' : app ? '启动 App' : '新建会话')
    : (plan.running ? '保存并重启 App' : '保存并启动');
  const secondary = unchanged
    ? '<button class="button secondary" data-action="close-drawer">取消</button>'
    : `<button class="button secondary" id="antigravitySave" ${saving ? 'disabled' : ''}>仅保存</button>`;
  const footer = selected ? `${secondary}
    <button class="button" id="antigravityLaunch" ${saving || plan.issue ? 'disabled' : ''}>${saving ? '处理中…' : launchLabel}</button>` : '';
  return { body, footer };
}

function clientDescription(client, providerName) {
  if (client.status === 'different_url') return '当前地址与本机网关不同，请核对配置。';
  if (client.status === 'inactive') return '已有 Rockfox 配置，尚未在应用中启用。';
  if (client.status === 'error') return '无法读取配置，请查看详情。';
  if (!client.provider) return '尚未配置网关';
  const route = [providerName(client.provider), client.providerAccount].filter(Boolean);
  const name = client.model || (client.id === 'vscode' ? '自定义端点' : client.id === 'claude' ? '兼容的 Claude 模型' : '');
  return [...route, name].filter(Boolean).join(' · ');
}

export function clientStatus(client) {
  return {
    configured: '已配置',
    different_url: '地址不匹配',
    inactive: '未启用',
    not_configured: '未配置',
    error: '配置异常',
  }[client.status] || '状态未知';
}

export function renderClientPreviewParts(plan, { providerName }) {
  const filesHtml = (plan.targetFiles || []).map(file => `
    <div class="drawer-section" style="margin-top:14px">
      <p class="drawer-section-title">${esc(file.action === 'create' ? '新建文件' : '更新文件')} · ${esc(file.path)}${file.backupWillBeCreated ? '（自动备份）' : ''}</p>
      <p class="field-note" style="margin:0 0 8px">${esc(file.summary)}</p>
      ${codeBlock(file.diffPreview)}
    </div>`).join('');
  const body = `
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
      <span class="field-label">应用重启</span>
      <span style="display:flex;gap:8px;align-items:flex-start;color:var(--muted);font-size:12px">
        <input id="configRestart" type="checkbox" style="width:16px;height:16px">写入后同时重启客户端应用（默认仅写入，不自动重启）。</span>
    </label>`;
  const footer = `
    <button class="button secondary" data-action="back-client-config" data-client="${esc(plan.client)}">返回修改</button>
    <button class="button" data-action="submit-client-config" data-client="${esc(plan.client)}" disabled>仅写入配置</button>`;
  return { body, footer };
}

export function renderBackupListBody(listed) {
  if (!listed?.backups?.length) {
    return emptyState('尚无可用备份', `目前在 ${listed?.targetPath || '目标目录'} 下没有找到受管配置备份。`, '', true);
  }
  const items = listed.backups.map(item => `
    <div class="key-value-row" style="align-items:center;gap:10px">
      <dt><span class="mono">${esc(item.id)}</span><br><small>${esc(formatTime(item.createdAt, true))} · ${esc(formatBytes(item.sizeBytes))}</small></dt>
      <dd><button class="button small secondary" data-action="preview-client-restore" data-client="${esc(listed.client)}" data-backup-id="${esc(item.id)}">预览恢复</button></dd>
    </div>`).join('');
  return `<div class="callout">${icon('shield')}<span>点击任意备份可先预览脱敏内容，再确认恢复；恢复前会再自动备份当前文件，不会暴露本机密钥。</span></div>
    <section class="drawer-section" style="margin-top:16px">
      <p class="drawer-section-title">目标文件 · ${esc(listed.targetPath)}</p>
      <dl class="key-value-list">${items}</dl>
    </section>`;
}

export function renderRestorePreviewParts(preview) {
  const body = `
    <div class="callout warning">${icon('alert')}<span>${esc(preview.note)}</span></div>
    <section class="drawer-section" style="margin-top:16px">
      <dl class="key-value-list">
        ${logDetailRow('目标文件', preview.targetPath)}
        ${logDetailRow('恢复来源', preview.backupId)}
      </dl>
    </section>
    <section class="drawer-section" style="margin-top:14px">
      <p class="drawer-section-title">将恢复的受管字段</p>
      ${codeBlock(preview.diffPreview)}
    </section>
    <label class="field" style="margin-top:16px">
      <span class="field-label">确认恢复</span>
      <span style="display:flex;gap:8px;align-items:flex-start;color:var(--muted);font-size:12px">
        <input id="restoreConfirmed" type="checkbox" style="width:16px;height:16px">我已核对脱敏内容，确认先备份当前文件再恢复此备份。</span>
    </label>`;
  const footer = `
    <button class="button secondary" data-action="open-client-backups" data-client="${esc(preview.client)}">返回列表</button>
    <button class="button" data-action="submit-client-restore" data-client="${esc(preview.client)}" disabled>确认恢复</button>`;
  return { body, footer };
}
