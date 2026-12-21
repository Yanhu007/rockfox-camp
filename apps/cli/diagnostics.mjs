import { filterLogRows } from '../../admin/modules/diagnostics.js';
import { isProviderId, providerDefinition } from '../../providerRegistry.mjs';
import { ProxyError } from '../../state.mjs';

const filters = 'provider account outcome action source search limit';
const ops = ['logs.list'];

async function rows({ call, values }) {
  const { provider, account, source, search, outcome = 'all', action = 'all', limit = '250' } = values;
  if ((account && !provider) || (source && !['client', 'admin'].includes(source))
    || !['all', 'issues', 'success', 'failure', 'partial', 'timeout', 'cancelled'].includes(outcome)) {
    throw new ProxyError('INVALID_ARGUMENT', 400);
  }
  const result = await call('logs.list', { limit });
  const data = filterLogRows(result.data, {
    search, outcome, actionFilter: action,
    providerFilter: account ? `${provider}/${account}` : provider || 'all',
    providerName: id => isProviderId(id) ? providerDefinition(id).name : id,
  }).filter(row => !source || source === row.requestSource);
  return { ...result, data };
}

const lines = result => result.data.map(row =>
  `${row.timestamp} · ${row.action} · ${row.provider || '网关'} · ${row.outcome} · HTTP ${row.status ?? '—'} · ${row.code || '—'} · ${row.id || '—'}`
).join('\n') || '没有匹配的记录。';

export const diagnosticCommands = {
  'logs list': { help: '筛选最近的请求（默认 250 条，最多 500 条）', flags: filters, ops, run: rows, format: lines },
  'logs show': {
    args: '<request-id>', help: '按完整请求 ID 查询轮转日志和当前日志', ops,
    async run({ call, positionals: [requestId] }) {
      if (!requestId) throw new ProxyError('INVALID_ARGUMENT', 400);
      const result = await call('logs.list', { requestId, limit: 1 });
      if (!result.matched) throw new ProxyError('ROTATED_OR_MISSING', 404);
      return result.matched;
    },
  },
  'logs summary': {
    help: '生成不含账户与模型标识的诊断摘要', flags: filters, ops, format: lines,
    async run(context) {
      const result = await rows(context);
      return { ...result, data: result.data.map(({ id, timestamp, provider, action, outcome, status, code }) =>
        ({ id, timestamp, provider, action, outcome, status, code })) };
    },
  },
};
