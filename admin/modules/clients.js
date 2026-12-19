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

export function renderClientRows(entries) {
  return entries.map(client => {
    const id = esc(client.id);
    const guide = client.actions.includes('guide');
    const logo = id.startsWith('antigravity-') ? 'antigravity' : id;
    return `<section class="client-quick-row">
      <span class="client-logo">${icon(`client-${logo}`)}</span>
      <div class="client-config-title"><h2>${esc(client.name)}</h2>
        <p>${esc(client.installation)} · ${esc(clientDescription(client))}</p></div>
      <span class="client-state" data-state="${esc(client.status)}">${clientStatus(client)}</span>
      <div class="client-quick-actions">
        <button class="button small secondary" data-action="client-details" data-client="${id}">详情</button>
        ${guide ? '' : `<button class="button small secondary" data-action="open-client-backups" data-client="${id}">备份恢复</button>`}
        <button class="button small" data-action="${guide ? 'client-guide' : 'configure-client'}" data-client="${id}">${guide ? '配置指引' : '配置'}</button>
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
  const picker = `<label class="field"><span class="field-label">允许使用的 Gemini 模型</span>
    <select id="antigravityModel" ${saving ? 'disabled' : ''}>
      ${selected ? '' : '<option value="unavailable" disabled selected>请重新选择可用模型</option>'}
      ${choices.map(item => `<option value="${esc(item.model || '')}" ${item === selected ? 'selected' : ''}>${esc(item.model || `全部 ${choices.length - 1} 个兼容模型`)}</option>`).join('')}
    </select></label>`;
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

function clientDescription(client) {
  if (client.sessionClient && client.provider === 'unified') return `统一 Gateway · ${client.model}`;
  if (client.sessionClient && client.provider) return `${client.provider} · ${client.providerAccount} · ${client.model}`;
  return {
    codex: '选择 Responses 模型，添加并切换供应商。',
    claude: '新建并选用独立的 Claude-3p 配置。',
    vscode: '在 VS Code 中添加自定义端点并保存密钥。',
    'antigravity-app': '在 macOS 桌面应用中使用 Gemini。',
    'antigravity-cli': '在独立终端中使用 Gemini，不影响已有 agy 会话。',
  }[client.id] || '';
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
