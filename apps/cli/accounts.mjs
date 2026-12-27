import { setTimeout as delay } from 'node:timers/promises';
import { stdin } from 'node:process';
import { ProxyError } from '../../state.mjs';
import { statusLabel } from '../../admin/modules/format.js';

function formatAccounts(value) {
  return (value.data ?? [value]).map(provider => {
    const rows = provider.accounts.map(account => {
      const id = account.login || account.id;
      return `  ${id}${account.label && account.label !== id ? ` · ${account.label}` : ''}`
        + `${provider.defaultAccount === id ? ' · 默认' : ''} · ${provider.kind === 'api-key' ? '密钥已保存' : statusLabel(account.state)}`;
    });
    return [`${provider.name || provider.providerId} (${provider.providerId})`,
      ...rows, ...(provider.unassignedAccounts ?? []).map(a => `  ${a.login} · 待分类`),
      provider.error || provider.hostError || (!rows.length && '  未连接')].filter(Boolean).join('\n');
  }).join('\n');
}

async function target(context, needsAccount) {
  const { values, call, choose } = context;
  const provider = values.provider || await choose('选择供应商', async () =>
    (await call('accounts.list')).data.filter(p => p.supported !== false).map(p => p.providerId), '--provider');
  if (!needsAccount) return { provider };
  const account = values.account || await choose('选择账户', async () => {
    const result = await call('accounts.list', { provider });
    const rows = context.name === 'accounts assign' ? result.unassignedAccounts : result.accounts;
    return (rows ?? []).map(row => row.login || row.id);
  }, '--account');
  return { provider, account };
}

function publicFlow(flow) {
  const { id, providerId, status, mode, addedAccounts, updatedAccount, error, browserOpened, codeCopied } = flow;
  return { id, providerId, status, mode, addedAccounts, updatedAccount, error, browserOpened, codeCopied };
}

async function readApiKey(context) {
  if (!context.values['key-stdin']) return context.askSecret('Agnes API Key（输入不显示）：');
  if (stdin.isTTY) throw new ProxyError('AGNES_KEY_INPUT_REQUIRED', 400);
  let value = '';
  for await (const chunk of stdin) {
    if (value.length + chunk.length > 1026) throw new ProxyError('INVALID_AGNES_API_KEY', 400);
    value += chunk;
  }
  return value.trim();
}

async function login(context) {
  const { call, interactive, confirm, progress } = context;
  const selected = await target(context, context.name === 'accounts reauth');
  if (selected.provider === 'zhipu') {
    const apiKey = process.env.ZHIPU_API_KEY;
    if (!apiKey?.trim()) {
      throw Object.assign(new ProxyError('ZHIPU_LOGIN_REQUIRED', 401), {
        next: '在工作台输入密钥，或为本次命令设置 ZHIPU_API_KEY 后重试。',
      });
    }
    await confirm(`将智谱 API Key 保存到本机私有文件${selected.account ? `并替换 ${selected.account}` : ''}？保存不发送推理请求。`);
    return publicFlow(await call('accounts.login', { ...selected, apiKey, confirm: true }));
  }
  const keyLogin = selected.provider === 'agnes';
  if (!keyLogin && context.values['key-stdin']) throw new ProxyError('INVALID_ARGUMENT', 400);
  await confirm(keyLogin
    ? `从 https://platform.agnes-ai.com/ 创建 API Key。确认查询模型目录并${selected.account ? `替换 ${selected.account} 的密钥` : '保存到系统凭据库'}？`
    : `开始 ${selected.provider} ${selected.account ? `账户 ${selected.account} 的重新授权` : '登录'}？将打开系统授权界面。`);
  let flow = await call('accounts.login', {
    ...selected, ...(keyLogin && { apiKey: await readApiKey(context) }), confirm: true,
  });
  const initialId = flow.id;
  let shown;
  while (interactive && ['starting', 'waiting'].includes(flow.status)) {
    if (flow.code && flow.code !== shown) {
      shown = flow.code;
      progress(`请在 ${flow.verificationUrl} 输入一次性验证码 ${flow.code}${flow.codeCopied ? '（已复制）' : ''}。`);
    }
    await delay(600);
    flow = await call('accounts.status', { provider: selected.provider });
    if (flow.id !== initialId) throw new ProxyError('LOGIN_FLOW_CHANGED', 409);
  }
  if (flow.status === 'failed') throw new ProxyError(flow.error || 'LOGIN_FAILED', 401);
  if (flow.status === 'cancelled') throw new ProxyError('OPERATION_CANCELLED', 409);
  return publicFlow(flow);
}

function mutation(verb, question) {
  return {
    help: question, flags: 'provider account confirm', ops: ['accounts.list', `accounts.${verb}`],
    async run(context) {
      const selected = await target(context, true);
      const warning = verb !== 'remove' || ['m365', 'zhipu'].includes(selected.provider) ? ''
        : selected.provider === 'agnes' ? '将删除系统凭据库中的 API Key，不在 Agnes 平台撤销密钥。'
          : '这会让本机 gh 退出该账户，其他工具也会受影响。';
      await context.confirm(`${selected.provider} / ${selected.account}：${question}？${warning}`);
      return context.call(`accounts.${verb}`, { ...selected, confirm: true });
    },
    format: result => `${question}：${result.provider} / ${result.defaultAccount ?? result.account} · 已完成`,
  };
}

const loginOps = ['accounts.list', 'accounts.login', 'accounts.status'];
const formatFlow = flow => flow.mode === 'api-key' && flow.status === 'complete'
  ? `${flow.providerId} / ${flow.updatedAccount || flow.addedAccounts[0]} · 密钥已保存，推理未验证`
  : [flow.providerId, flow.updatedAccount || flow.addedAccounts?.join('、'), flow.status, flow.error]
    .filter(Boolean).join(' · ');
export const accountCommands = {
  'providers list': {
    help: '列出供应商及本机支持状态', ops: ['overview'],
    async run({ call }) {
      return (await call('overview')).providers.map(({ id, name, supported, healthState, accountCount }) =>
        ({ id, name, supported, healthState, accountCount }));
    },
    format: rows => rows.map(p => `${p.id} · ${p.name} · ${statusLabel(p.healthState)} · ${p.accountCount} 个账户`).join('\n'),
  },
  'accounts list': {
    help: '查看账户、所属供应商与默认账户', flags: 'provider refresh', ops: ['accounts.list'],
    run: ({ call, values }) => call('accounts.list', { provider: values.provider, refresh: values.refresh }),
    format: formatAccounts,
  },
  'accounts login': {
    help: '添加账户。智谱从 ZHIPU_API_KEY 读取密钥；Agnes 可用 --key-stdin 从管道读取密钥',
    flags: 'provider key-stdin confirm', ops: loginOps, run: login, format: formatFlow,
  },
  'accounts reauth': { help: '更新指定账户的认证', flags: 'provider account key-stdin confirm', ops: loginOps, run: login, format: formatFlow },
  'accounts status': {
    help: '查看登录进度', flags: 'provider', ops: ['accounts.list', 'accounts.status'],
    run: async context => publicFlow(await context.call('accounts.status', await target(context, false))),
    format: formatFlow,
  },
  'accounts cancel': {
    help: '取消该供应商的当前登录', flags: 'provider confirm', ops: ['accounts.list', 'accounts.cancel'],
    async run(context) {
      const selected = await target(context, false);
      await context.confirm(`取消 ${selected.provider} 正在进行的登录？`);
      return publicFlow(await context.call('accounts.cancel', selected));
    },
    format: formatFlow,
  },
  'accounts default': mutation('default', '设为默认账户'),
  'accounts assign': mutation('assign', '将待分类账户分配到该供应商'),
  'accounts remove': mutation('remove', '移除账户'),
};
