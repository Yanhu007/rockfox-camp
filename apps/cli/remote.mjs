import { ProxyError } from '../../state.mjs';

function parsePublishSpec(spec) {
  if (!spec) return undefined;
  return spec.split(',').map(part => part.trim()).filter(Boolean).map(entry => {
    const eq = entry.indexOf('=');
    if (eq <= 0) throw new ProxyError('INVALID_ARGUMENT', 400);
    const publicId = entry.slice(0, eq).trim();
    const target = entry.slice(eq + 1).trim();
    const parts = target.split('/');
    if (parts.length !== 3 || parts.some(p => !p)) throw new ProxyError('INVALID_ARGUMENT', 400);
    return { publicId, provider: parts[0], account: parts[1], modelId: parts[2] };
  });
}

function parseIntFlag(value) {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) throw new ProxyError('INVALID_ARGUMENT', 400);
  return Number(value);
}

function formatStatus(data) {
  const modeLabel = data.mode === 'public' ? '公网' : data.mode === 'lan' ? '局域网' : '仅本机';
  const lines = [
    `远程访问：${data.enabled ? '已开启' : '已关闭'}（${modeLabel}）`,
    `监听状态：${data.listening ? `运行中 (${data.listenUrl})` : '未监听'}${data.error ? ` · 异常 ${data.error}` : ''}`,
    `公开地址：${data.publicUrl || '未配置'}`,
    `已发布模型：${data.publishedModels?.length || 0} 个 · 远程密钥：${data.keys?.length || 0} 把 · 活跃并发：${data.active} / ${data.maxConcurrent}`,
  ];
  return lines.join('\n');
}

function formatKeys(data) {
  const keys = data.keys || [];
  if (!keys.length) return '尚未生成远程 API Key。';
  return keys.map(k =>
    `${k.id}  ${k.status}  ${k.keyPreview}  ${k.name}  今日:${k.quotaUsage?.dayCount ?? 0}${k.dailyLimit ? `/${k.dailyLimit}` : ''}`,
  ).join('\n');
}

function formatCreated(data) {
  const lines = [
    `已生成远程 API Key（仅显示一次，请妥善保存）：`,
    `Key ID:   ${data.key.id}`,
    `API Key:  ${data.apiKey}`,
  ];
  if (data.endpoint) {
    lines.push(`Base URL (OpenAI):    ${data.endpoint.baseUrl}`);
    lines.push(`Base URL (Anthropic): ${data.endpoint.anthropicBaseUrl}`);
  }
  return lines.join('\n');
}

export const remoteCommands = {
  'remote status': {
    help: '查看远程访问配置、监听状态与脱敏密钥摘要',
    ops: ['remote.status'],
    run: ({ call }) => call('remote.status'),
    format: formatStatus,
  },
  'remote config': {
    help: '配置或开关远程推理入口（默认仅本机，开启前需确认）',
    flags: 'enable disable mode public-url listen-host listen-port tls-cert tls-key max-concurrent publish confirm',
    ops: ['remote.config.set'],
    async run({ call, values, confirm }) {
      if (values.enable && values.disable) throw new ProxyError('INVALID_ARGUMENT', 400);
      const patch = {};
      if (values.enable) patch.enabled = true;
      if (values.disable) {
        patch.enabled = false;
        patch.mode = 'local';
      }
      if (values.mode !== undefined) patch.mode = values.mode;
      if (values['public-url'] !== undefined) patch.publicUrl = values['public-url'] || null;
      if (values['listen-host'] !== undefined) patch.listenHost = values['listen-host'];
      if (values['listen-port'] !== undefined) patch.listenPort = parseIntFlag(values['listen-port']);
      if (values['tls-cert'] !== undefined) patch.tlsCertPath = values['tls-cert'] || null;
      if (values['tls-key'] !== undefined) patch.tlsKeyPath = values['tls-key'] || null;
      if (values['max-concurrent'] !== undefined) patch.maxConcurrent = parseIntFlag(values['max-concurrent']);
      if (values.publish !== undefined) patch.publishedModels = parsePublishSpec(values.publish);
      if (Object.keys(patch).length === 0) throw new ProxyError('INVALID_ARGUMENT', 400);
      const notice = patch.enabled
        ? '开启远程访问后，持有远程密钥的设备将消耗当前服务器的上游账户额度。确认更新远程访问配置？'
        : '确认更新远程访问配置？';
      await confirm(notice);
      return call('remote.config.set', { ...patch, confirm: true });
    },
    format: formatStatus,
  },
  'remote keys': {
    help: '列出远程 API Key（脱敏信息与周期用量）',
    ops: ['remote.keys.list'],
    run: ({ call }) => call('remote.keys.list'),
    format: formatKeys,
  },
  'remote key-create': {
    help: '在服务器本机生成一次性远程 API Key',
    flags: 'name models expires-at rate-limit max-concurrent daily-limit monthly-limit confirm',
    ops: ['remote.keys.create'],
    async run({ call, values, confirm }) {
      if (!values.name) throw new ProxyError('INVALID_ARGUMENT', 400);
      const payload = {
        name: values.name,
        ...(values.models ? { allowedModels: values.models.split(',').map(s => s.trim()).filter(Boolean) } : {}),
        ...(values['expires-at'] ? { expiresAt: values['expires-at'] } : {}),
        ...(values['rate-limit'] !== undefined ? { rateLimitPerMinute: parseIntFlag(values['rate-limit']) } : {}),
        ...(values['max-concurrent'] !== undefined ? { maxConcurrent: parseIntFlag(values['max-concurrent']) } : {}),
        ...(values['daily-limit'] !== undefined ? { dailyLimit: parseIntFlag(values['daily-limit']) } : {}),
        ...(values['monthly-limit'] !== undefined ? { monthlyLimit: parseIntFlag(values['monthly-limit']) } : {}),
      };
      await confirm(`为「${values.name}」生成远程 API Key？明文密钥仅本次显示一次。`);
      return call('remote.keys.create', { ...payload, confirm: true });
    },
    format: formatCreated,
  },
  'remote key-rotate': {
    help: '轮换指定远程 API Key（旧密钥立即失效，保留原周期额度）',
    flags: 'key-id confirm',
    ops: ['remote.keys.rotate'],
    async run({ call, values, confirm }) {
      if (!values['key-id']) throw new ProxyError('INVALID_ARGUMENT', 400);
      await confirm(`轮换远程密钥 ${values['key-id']}？旧密钥将立即失效并断开在途连接。`);
      return call('remote.keys.rotate', { keyId: values['key-id'], confirm: true });
    },
    format: formatCreated,
  },
  'remote key-revoke': {
    help: '永久撤销指定远程 API Key 并中止在途请求',
    flags: 'key-id confirm',
    ops: ['remote.keys.revoke'],
    async run({ call, values, confirm }) {
      if (!values['key-id']) throw new ProxyError('INVALID_ARGUMENT', 400);
      await confirm(`永久撤销远程密钥 ${values['key-id']}？撤销后不可恢复。`);
      return call('remote.keys.revoke', { keyId: values['key-id'], confirm: true });
    },
    format: data => `已撤销远程密钥 ${data.key.id}（${data.key.name}）。`,
  },
};
