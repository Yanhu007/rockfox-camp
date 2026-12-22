import { ProxyError } from '../../state.mjs';
import { formatHistoryNotice, formatTokens } from '../../admin/modules/format.js';

function accountTarget(values) {
  if (!values.provider || !values.account || values.provider === 'unified') {
    throw Object.assign(new ProxyError('INVALID_ARGUMENT', 400), { next: '请同时指定 --provider 和 --account。' });
  }
  return { provider: values.provider, account: values.account, refresh: values.refresh };
}

function historyReport(history) {
  return [
    `长期趋势 · ${history.enabled ? '已启用' : '已停用'} · 保留 ${history.retentionDays} 天 · 上限 ${history.maxBytes} B`,
    `${history.windowDays} 天内有 ${history.coveredDays} 天记录，未覆盖的日期不计为零。`,
    ...history.days.map(day => `${day.date} · ${day.requests} 次请求 · ${formatTokens(day.totalTokens)} Token`),
  ].join('\n');
}

export const usageCommands = {
  'usage summary': {
    help: '本机用量与覆盖率，时间范围 1h/24h/7d/30d', flags: 'provider account range model', ops: ['usage.summary'],
    run({ call, values }) {
      if (values.account) accountTarget(values);
      return call('usage.summary', { range: values.range, provider: values.provider === 'unified' ? undefined : values.provider,
        account: values.account, trendModel: values.model });
    },
    format: s => [
      `本机网关 · ${s.totalRequests} 次请求 · 成功 ${s.successfulRequests} · 失败 ${s.failedRequests}`,
      `总计 ${formatTokens(s.totalTokens)} Token · 缓存 ${formatTokens(s.cachedTokens)} · 覆盖率 ${s.coveragePercent == null ? '未知' : `${s.coveragePercent}%`}`,
      ...(s.byModel || []).map(m => `${m.model} · ${formatTokens(m.totalTokens)} Token`),
      formatHistoryNotice(s.historyWindow, Date.parse(s.since)),
    ].filter(Boolean).join('\n'),
  },
  'usage history': {
    help: '按 UTC 日查看本机长期趋势', flags: 'days', ops: ['usage.history'],
    run: ({ call, values }) => call('usage.history', { days: values.days }), format: historyReport,
  },
  'usage settings': {
    help: '查看或修改历史设置（enabled: true/false）', flags: 'enabled retention-days max-bytes confirm',
    ops: ['usage.history', 'usage.settings'],
    async run({ values, confirm, call }) {
      const { enabled, 'retention-days': retentionDays, 'max-bytes': maxBytes } = values;
      if ([enabled, retentionDays, maxBytes].every(v => v === undefined)) return call('usage.history', { days: 1 });
      if (enabled !== undefined && !['true', 'false'].includes(enabled)) throw new ProxyError('INVALID_ARGUMENT', 400);
      await confirm('修改长期趋势设置？缩短保留时间或减小容量可能删除较早的汇总。');
      return call('usage.settings', { enabled: enabled === undefined ? undefined : enabled === 'true', retentionDays, maxBytes, confirm: true });
    },
    format: historyReport,
  },
  'usage clear': {
    help: '仅清空长期汇总，不删除审计日志', flags: 'confirm', ops: ['usage.clear'],
    async run({ confirm, call }) {
      await confirm('清空所有长期用量汇总？不会删除审计日志，也不会从旧日志重建汇总。');
      return call('usage.clear', { confirm: true });
    },
    format: historyReport,
  },
  quota: {
    help: '查看指定账户的上游额度', flags: 'provider account refresh', ops: ['quota'],
    run: ({ call, values }) => call('quota', accountTarget(values)),
    format: q => `账户额度 · ${q.plan ?? '未知计划'} · ${q.unlimited ? '不限量' : `剩余 ${q.remaining ?? '未知'}`} · 重置时间 ${q.resetsAt ?? '未知'}`,
  },
  'billing scopes': {
    help: '查询可见的个人与组织账单范围', flags: 'provider account refresh', ops: ['billing.scopes'],
    run: ({ call, values }) => call('billing.scopes', accountTarget(values)),
  },
  'billing show': {
    help: '查询官方账单，默认个人、本月', flags: 'provider account organization year month refresh', ops: ['billing.show'],
    run({ call, values }) {
      const { provider, account, refresh } = accountTarget(values);
      return call('billing.show', { provider, githubAccount: account, account: values.organization ?? account,
        scope: values.organization ? 'organization' : 'user', year: values.year, month: values.month, refresh });
    },
  },
};
