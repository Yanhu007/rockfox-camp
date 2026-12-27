import {
  compareModelCatalogs, filterModels, GATEWAY_WIRES, MODEL_CATEGORIES, modelSupportedWires,
} from '../../capabilities.mjs';
import { ProxyError } from '../../state.mjs';

const uncertain = catalog => catalog.partial || catalog.stale || Boolean(catalog.errors?.length);
const scope = 'provider account';

async function catalog({ values, call, name }) {
  const { provider = 'unified', account, wire, category, search } = values;
  if (provider === 'unified' && account) throw new ProxyError('AMBIGUOUS_PROVIDER_ACCOUNT', 400);
  if (wire && !GATEWAY_WIRES.includes(wire)) throw new ProxyError('INVALID_WIRE', 400);
  if (category && !MODEL_CATEGORIES.has(category)) throw new ProxyError('INVALID_ARGUMENT', 400);
  const result = await call('models.list', { provider, account, refresh: name === 'models refresh' });
  if (name === 'models show' || name === 'models test') return result;
  const data = filterModels(result.data, {
    search, categories: category ? new Set([category]) : MODEL_CATEGORIES, wireFilter: wire || 'all',
  });
  return { ...result, data, total: data.length, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null };
}

async function selectedModel(context) {
  const result = await catalog(context);
  const options = result.data.filter(m => result.provider !== 'unified' || !m.isDefaultAlias);
  const id = context.values.model || await context.choose('选择模型', () => options.map(m => m.id), '--model');
  const model = options.find(item => item.id === id);
  if (!model) throw new ProxyError(uncertain(result) ? 'INCOMPLETE_MODEL_CATALOG' : 'MODEL_NOT_FOUND', 409);
  return { model, provider: result.provider, providerAccount: result.providerAccount,
    uncertain: uncertain(result), wires: modelSupportedWires(model) };
}

async function testModel(context) {
  const { model, provider, providerAccount, wires } = await selectedModel(context);
  if (!wires.length) throw new ProxyError('MODEL_WIRE_NOT_SUPPORTED', 409);
  const wire = context.values.wire ?? (wires.length === 1 ? wires[0]
    : await context.choose('选择测试协议', () => wires, '--wire'));
  if (!wires.includes(wire)) throw new ProxyError('MODEL_WIRE_NOT_SUPPORTED', 409);
  await context.confirm(`测试 ${[provider, providerAccount, model.id].filter(Boolean).join(' / ')}（${wire}）？将实际调用上游并可能消耗额度。`);
  return context.call('models.test', { provider, providerAccount, model: model.id, wire, confirm: true });
}

async function compare({ call, values }) {
  const targets = [values.left, values.right].map(value => {
    if (!/^[a-z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(value)) throw new ProxyError('INVALID_ARGUMENT', 400);
    const [provider, account] = value.split('/');
    if (provider === 'unified') throw new ProxyError('AMBIGUOUS_PROVIDER_ACCOUNT', 400);
    return { provider, account };
  });
  const [a, b] = await Promise.all(targets.map(target => call('models.list', target)));
  const { mapA, mapB, allIds } = compareModelCatalogs(a.data, b.data);
  const describe = model => model ? { wires: modelSupportedWires(model), limits: model.capabilities?.limits ?? null } : null;
  return { left: values.left, right: values.right, uncertain: uncertain(a) || uncertain(b),
    data: allIds.map(id => ({ id, left: describe(mapA.get(id)), right: describe(mapB.get(id)) })) };
}

const list = {
  flags: `${scope} category wire search`, ops: ['models.list'], run: catalog,
  format: result => [
    `${result.provider} · ${result.data.length} 项${result.source === 'preset' ? ' · 内置目录，非授权验证' : ''}${uncertain(result) ? ' · 目录陈旧或不完整' : ''}`,
    ...result.data.map(m => `${m.id}  ${modelSupportedWires(m).join(', ') || '暂无兼容协议'}${m.isDefaultAlias ? ' · 默认别名' : ''}`),
  ].join('\n'),
};
export const modelCommands = {
  'models list': { ...list, help: '列出模型，可按类别、协议和名称筛选' },
  'models refresh': { ...list, help: '刷新目录后列出模型' },
  'models show': { help: '按精确 ID 查看模型和协议', flags: `${scope} model`, ops: ['models.list'], run: selectedModel },
  'models compare': {
    help: '对比两个供应商/账户的目录，参数格式为 provider/account', flags: 'left right', ops: ['models.list'], run: compare,
    format: result => {
      const show = model => model ? `${model.wires.join(',') || '—'} · ${model.limits?.max_context_window_tokens ?? '?'}/${model.limits?.max_output_tokens ?? '?'}`
        : result.uncertain ? '未知' : '未提供';
      return [`模型 · 协议 · 上下文/输出上限 | ${result.left} | ${result.right}${result.uncertain ? '（待核对）' : ''}`,
        ...result.data.map(row => `${row.id} | ${show(row.left)} | ${show(row.right)}`)].join('\n');
    },
  },
  'models test': {
    help: `经确认发送合成测试，可选协议：${GATEWAY_WIRES.join(', ')}`,
    flags: `${scope} model wire confirm`, ops: ['models.list', 'models.test'], run: testModel,
    format: result => `测试成功 · ${result.model} · ${result.wire} · ${result.durationMs} ms · ${result.requestId}`,
  },
};
