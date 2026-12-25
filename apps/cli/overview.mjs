import { formatUptime, statusLabel } from '../../admin/modules/format.js';
import { serviceStatus } from '../../packages/bootstrap/service.mjs';

function healthReport(health) {
  const states = { healthy: '运行正常', attention: '需要处理', insufficient_data: '样本不足' };
  return [
    `近 ${health.windowMinutes} 分钟 · ${states[health.status]} · ${health.evaluatedRequests} 次推理`,
    ...health.findings.map(f => `${f.title}\n  ${f.suggestion}${f.evidence.latestRequestId ? ` (${f.evidence.latestRequestId})` : ''}`),
  ].join('\n');
}

async function systemInfo({ call, options }) {
  const server = await serviceStatus(options);
  if (server.status !== 'running') return { status: server.status };
  const [{ gateway, storage, limits, providers }, startup] = await Promise.all([call('overview'), call('service.startup')]);
  return { status: gateway.status, gateway, storage, limits, loginStartup: startup.status, startupIssue: startup.issue, version: server.version,
    protocol: server.protocol, providers: providers.map(({ id, supported }) => ({ id, supported })) };
}

export const overviewCommands = {
  overview: {
    help: '查看工作台、健康建议和近期请求', ops: ['overview'],
    async run({ call }) {
      const { gateway, metrics, providers, health, recent, clientHub } = await call('overview');
      return { gateway, metrics, providers, health, recent, clientCount: clientHub.members.length, clientError: clientHub.error };
    },
    format: ({ gateway, providers, metrics, clientCount, clientError, recent, health }) => [
      `Rockfox Camp · ${statusLabel(gateway.status)} · ${gateway.url}`,
      `客户端 ${clientError || clientCount} · 活跃请求 ${metrics.active}/${metrics.maximumConcurrent}`,
      ...providers.map(p => `${p.name} · ${statusLabel(p.healthState)} · ${p.accountCount} 个账户`),
      healthReport(health),
      ...recent.map(r => `${r.timestamp}  ${r.action}  ${statusLabel(r.outcome)}  ${r.id ?? ''}`),
    ].join('\n'),
  },
  health: {
    help: '查看账户、目录和近期推理健康，区分样本不足和实际异常', ops: ['health'],
    run: ({ call }) => call('health'), format: healthReport,
  },
  'system info': {
    help: '显示服务版本、平台能力、运行限制和数据目录', ops: ['overview', 'service.startup'], run: systemInfo,
    format: data => data.gateway ? [
      `Camp ${data.version} · ${data.gateway.platform} · Node ${data.gateway.node} · 已运行 ${formatUptime(data.gateway.uptimeSeconds)}`,
      `网关：${data.gateway.url}　工作台：${data.gateway.adminUrl}`,
      `数据目录：${data.storage.stateDirectory}　登录启动：${statusLabel(data.loginStartup)}`,
      `并发上限 ${data.limits.maximumConcurrent} · 超时 ${data.limits.timeoutMs} ms · 请求上限 ${data.limits.maximumRequestBytes} B`,
      `支持：${data.providers.filter(p => p.supported).map(p => p.id).join('、')}`,
    ].join('\n') : `服务未就绪（${data.status}），请运行 rockfox-camp doctor。`,
  },
  'system open-directory': {
    help: '在系统文件管理器打开当前服务的数据目录', ops: ['system.openDirectory'], flags: 'confirm',
    async run({ call, confirm }) {
      await confirm('在本机打开 Rockfox Camp 的私有数据目录？');
      return call('system.openDirectory', { confirm: true });
    },
    format: () => '已请求打开数据目录。',
  },
  'service status': {
    help: '检查服务和登录启动登记状态', ops: ['overview', 'service.startup'],
    async run(context) {
      const { status, loginStartup, startupIssue, storage } = await systemInfo(context);
      return { status, loginStartup: loginStartup ?? 'unknown', startupIssue, startupName: storage?.startupName };
    },
    format: s => `本机服务：${({ stopped: '已停止', stopping: '正在停止', validating: '正在验证候选版本' })[s.status] ?? statusLabel(s.status)} · 登录启动：${statusLabel(s.loginStartup)}`,
  },
};
