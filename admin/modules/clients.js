import {
  codeBlock,
  esc,
  icon,
  logDetailRow,
} from './format.js';

export function clientDescription(client) {
  return {
    codex: '选择 Responses 模型，添加并切换供应商。',
    claude: '新建并选用独立的 Claude-3p 配置。',
    vscode: '在 VS Code 中添加自定义端点并保存密钥。',
  }[client.id] || '';
}

export function clientStatus(client) {
  return {
    configured: '已接入',
    different_url: '未接入',
    inactive: '未接入',
    not_configured: '未接入',
    error: '配置异常',
  }[client.status] || '未接入';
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
