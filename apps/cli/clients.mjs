import { setTimeout as delay } from 'node:timers/promises';
import { ProxyError } from '../../state.mjs';
import { clientEntries } from '../../admin/modules/clients.js';
import { formatBytes, statusLabel } from '../../admin/modules/format.js';

const phases = {
  pending: '准备中', downloading: '下载中', verifying: '正在校验', installing: '安装中',
  inspecting: '正在复检', configuring: '正在配置', completed: '已完成', failed: '失败', cancelled: '已取消',
};
const clientArg = { args: '<client>' };
const scope = 'provider account';
const target = values => {
  if (values.account && (!values.provider || values.provider === 'unified')) throw new ProxyError('AMBIGUOUS_PROVIDER_ACCOUNT', 400);
  return { provider: values.provider, account: values.account };
};

function jobLine(job) {
  const p = job.progress;
  const downloaded = job.phase === 'downloading' && p
    ? ` · ${formatBytes(p.bytes)}${p.totalBytes ? ` / ${formatBytes(p.totalBytes)} (${p.percent}%)` : ''}` : '';
  return `${job.client} · ${phases[job.phase]}${downloaded} · ${job.id}${job.code ? ` · ${job.code}` : ''}`;
}

async function watch(context, jobId) {
  let previous;
  for (;;) {
    const job = await context.call('jobs.show', { jobId });
    if (['completed', 'failed', 'cancelled'].includes(job.phase)) return job;
    const line = jobLine(job);
    if (line !== previous) context.progress(line);
    previous = line;
    await delay(750);
  }
}

async function follow(context, result) {
  if (!result.job) return result;
  if (!context.interactive && !context.values.wait) return result;
  return watch(context, result.job.id);
}

function planLabel(plan) {
  const route = [plan.provider, plan.account].filter(Boolean).join(' / ');
  const action = { start: '启动应用', session: '新建终端会话', restart: '关闭并重启应用' }[plan.action];
  return [
    plan.release && `安装 ${plan.client} ${plan.release.version} → ${plan.release.target}`,
    plan.release?.interactive && '请在 Claude 安装窗口按提示授权或选择不安装 Cowork，安装完成后将自动继续配置。',
    route && `${plan.client} · ${route} · ${plan.modelCount} 个兼容模型`,
    plan.mappedModel && `Claude Desktop 兼容模式：Sonnet / Opus / Haiku → ${plan.model}（${plan.provider === 'agnes' || String(plan.model || '').startsWith('agnes/') ? '经 Chat Completions 适配' : '经网关直接转发 Messages'}，计为 1 个真实模型）`,
    plan.mappedCatalog && `Claude Desktop 兼容模式：已将全部 ${plan.modelCount} 个兼容模型映射为 Anthropic 兼容路由写入模型列表；目录变化后需重新配置。`,
    plan.explicitModelList && `Claude Desktop 启动时先检查 ${plan.choices[0]}；目录变化后需重新配置。`,
    plan.modelChange && `默认模型将从 ${plan.modelChange.previous} 切换到 ${plan.modelChange.next}`,
    plan.client === 'codex-cli' && '与桌面版共用 Codex 配置',
    plan.targetGroup && (plan.targetGroup.ready ? `备份并更新模型组 ${plan.targetGroup.groupName}` : '请先在 VS Code 建立 Rockfox Camp 组并填写密钥'),
    plan.conflict && (plan.client === 'vscode' ? '将切换网关，请在 VS Code 中将该组的 API Key 更新为当前网关的 vscode.key' : '将替换其他配置'),
    action && (plan.launch ? action : '仅保存，不启动'),
    plan.issue,
  ].filter(Boolean).join('\n');
}

function resultLabel(result) {
  if (result.job) return `${jobLine(result.job)}\n查看进度：rockfox-camp jobs watch ${result.job.id}`;
  if (result.phase) return jobLine(result);
  if (result.planId) return `${planLabel(result)}\n计划 ID：${result.planId}（有效期 5 分钟）`;
  if (result.selectModel) return `需要指定 --model：\n${result.choices.join('\n')}`;
  const outcomes = { terminal: '已请求打开新终端，请在终端确认会话状态。', opened: '已请求打开应用。',
    started: '应用进程已启动。', restarted: '应用已重启。', saved: '配置已保存。', success: '操作完成。' };
  return `${outcomes[result.outcome] ?? result.outcome}${result.code ? ` · ${result.code}` : ''}`;
}

async function connect(context) {
  const { call, values, confirm, positionals: [client] } = context;
  let planId = values.apply;
  let restart = Boolean(values['allow-restart']);
  let replace = Boolean(values['allow-replace']);
  if (planId !== undefined) {
    if (!planId || values.plan || values.provider || values.account || values.model || values['no-launch']) {
      throw new ProxyError('INVALID_ARGUMENT', 400);
    }
  } else {
    if (client === 'vscode' && values.model) throw new ProxyError('INVALID_ARGUMENT', 400);
    const input = { client, ...target(values), model: values.model, launch: values['no-launch'] ? false : undefined };
    let plan = await call('clients.preview', input);
    if (values.plan) return plan;
    if (plan.selectModel) {
      input.model = await context.choose('选择一个兼容的 Chat Completions 模型', () => plan.choices, '--model');
      plan = await call('clients.preview', input);
    }
    if (plan.targetGroup && !plan.targetGroup.ready) {
      throw Object.assign(new ProxyError('VSCODE_GROUP_NOT_FOUND', 409), {
        next: '在 VS Code 的 Chat: Manage Language Models → Add Models → Custom Endpoint 中创建 Rockfox Camp 组，在原生密码框填写 vscode.key 后重试。',
      });
    }
    if (plan.conflict) {
      await confirm('将替换当前客户端的其他配置，是否继续？', 'allow-replace');
      replace = true;
    }
    if (plan.action === 'restart' && plan.launch) {
      await confirm('请先保存工作。允许关闭并重启正在运行的应用？', 'allow-restart');
      restart = true;
    }
    await confirm(`${planLabel(plan)}\n确认执行以上计划？`);
    planId = plan.planId;
  }
  const result = client === 'vscode'
    ? await call('clients.vscode.configure', { planId, ...(replace && { replace }), confirm: true })
    : await call('clients.connect', { client, planId, restart, replace, confirm: true });
  return follow(context, result);
}

async function runClient({ call, values, positionals: [client] }) {
  const item = await call('clients.inspect', { client });
  const action = values.action ?? (item.kind === 'cli' ? 'session' : item.installation.running ? 'open' : 'start');
  if (!['open', 'start', 'session'].includes(action)) throw new ProxyError('INVALID_ARGUMENT', 400);
  let saved;
  if (client.startsWith('antigravity-') && action !== 'open') {
    saved = (await call('overview')).antigravity.find(row => `antigravity-${row.client}` === client)?.saved;
  }
  return call('clients.run', { client, action, target: saved, confirm: true });
}

async function restartClient({ call, confirm, positionals: [client] }) {
  const { installation, added } = await call('clients.inspect', { client });
  if (!added || !installation.running) throw new ProxyError('CLIENT_STATE_CHANGED', 409);
  if (client === 'antigravity-app') {
    const plan = await call('clients.preview', { client });
    if (!plan.unchanged || plan.action !== 'restart' || !plan.launch) throw new ProxyError('CLIENT_STATE_CHANGED', 409);
    await confirm('请先保存工作。确认按现有配置重启 Antigravity？');
    return call('clients.connect', { client, planId: plan.planId, restart: true, confirm: true });
  }
  const insights = await call('clients.insights');
  const lifecycle = insights.results.find(item => item.id === client)?.lifecycle;
  if (lifecycle?.action !== 'restart') throw new ProxyError(lifecycle?.issue || 'CLIENT_STATE_CHANGED', 409);
  await confirm(`请先保存工作。确认重启 ${client}？`);
  return call('clients.restart', { client, confirm: true, revision: lifecycle.revision });
}

const connectSpec = {
  ...clientArg, flags: `${scope} model plan apply confirm allow-replace allow-restart no-launch wait`,
  ops: ['clients.preview', 'clients.connect', 'clients.vscode.configure', 'jobs.show'], run: connect, format: resultLabel,
};
export const clientCommands = {
  'clients catalog': {
    help: '查找受支持的客户端', flags: 'search kind all cursor', ops: ['clients.catalog'],
    run: ({ call, values }) => call('clients.catalog', { q: values.search, kind: values.kind, all: values.all, cursor: values.cursor }),
    format: catalog => [...catalog.entries.map(e => `${e.id} · ${e.name} · ${!e.supported ? '当前平台不支持' : e.added ? '已添加' : '可添加'}`),
      catalog.next && `下一页：--cursor ${catalog.next}`].filter(Boolean).join('\n') || '没有匹配的客户端。',
  },
  'clients list': {
    help: '查看已添加客户端、受管配置和最新调用', ops: ['overview', 'clients.insights'],
    async run({ call }) {
      const state = await call('overview');
      if (state.clientHub.error) throw new ProxyError(state.clientHub.error, 500);
      const entries = clientEntries(state);
      const { results } = await call('clients.insights');
      return state.clientHub.members.map(m => ({ ...m, ...entries.find(e => e.id === m.id), ...results.find(r => r.id === m.id) }));
    },
    format: rows => rows.map(r => `${r.id} · ${r.name} · ${statusLabel(r.status)} · ${r.provider || '—'} · ${r.issue || (r.restartRequired ? '待重启' : `${r.modelCount ?? '未知'} 个模型`)}`).join('\n') || '还没有添加客户端。请运行 rockfox-camp clients catalog。',
  },
  'clients shortcuts': {
    help: '查看系统菜单可用操作，--refresh 仅检测个人列表', flags: 'refresh', ops: ['clients.shortcuts'],
    run: ({ call, values }) => call('clients.shortcuts', { refresh: values.refresh }),
    format: ({ members, authorizationRequired, job }) => [
      authorizationRequired && '有账户需要重新授权',
      job && jobLine(job),
      ...members.map(({ name, action }) => `${name} · ${{ start: '启动', open: '打开', session: '新建会话',
        restart: '重启（需确认）', manage: '查看客户端' }[action]}`),
    ].filter(Boolean).join('\n') || '还没有添加客户端。',
  },
  'clients inspect': { ...clientArg, help: '只读检测安装与运行状态', ops: ['clients.inspect'],
    run: ({ call, positionals: [client] }) => call('clients.inspect', { client }) },
  'clients connect': { ...connectSpec, help: '预览或执行接入计划' },
  'clients repair': { ...connectSpec, help: '重新检测并按原目标修复，可明确选择新目标' },
  'clients run': { ...clientArg, help: '打开、启动或新建会话（open/start/session），不会重启', flags: 'action',
    ops: ['clients.inspect', 'clients.run', 'overview'], run: runClient, format: resultLabel },
  'clients restart': { ...clientArg, help: '按现有设置正常重启，需确认', flags: 'confirm',
    ops: ['clients.inspect', 'clients.insights', 'clients.restart', 'clients.preview', 'clients.connect'],
    run: restartClient, format: resultLabel },
  'clients remove': {
    ...clientArg, help: '仅从个人列表移除', flags: 'confirm', ops: ['clients.remove'],
    async run({ call, confirm, positionals: [client] }) {
      await confirm(`从列表移除 ${client}？不会卸载、删除配置或停止同步。`);
      await call('clients.remove', { client, confirm: true });
      return { client, outcome: 'removed' };
    },
  },
  'clients install': {
    ...clientArg, help: '仅安装客户端，不改配置、不加入列表', flags: 'confirm plan wait',
    ops: ['clients.install.preview', 'clients.install', 'jobs.show'],
    async run(context) {
      const { call, confirm, values, positionals: [client] } = context;
      const plan = await call('clients.install.preview', { client });
      if (values.plan) return plan;
      await confirm(`安装 ${client} ${plan.version} 到 ${plan.target}？`);
      const job = await call('clients.install', { client, revision: plan.revision, confirm: true });
      return follow(context, { job });
    },
  },
  'clients updates': {
    help: '检查已添加客户端是否有新版本', flags: 'client force',
    ops: ['clients.updates.check'],
    run: ({ call, values }) => call('clients.updates.check', {
      ...(values.client ? { client: values.client } : {}),
      ...(values.force ? { force: true } : {}),
    }),
    format: ({ results }) => Object.entries(results || {}).map(([id, info]) => {
      if (!info) return `${id} · 未安装或无版本信息`;
      if (info.error) return `${id} · 检查失败（${info.error}）`;
      return info.updateAvailable
        ? `${id} · 有新版本 ${info.installedVersion} → ${info.latestVersion}${info.canUpgrade ? '（支持一键升级）' : '（需手动升级）'}`
        : `${id} · 已是最新（${info.installedVersion}）`;
    }).join('\n') || '还没有已添加的客户端。',
  },
  'clients upgrade': {
    ...clientArg, help: '一键升级已安装的客户端到最新版本', flags: 'confirm allow-restart plan wait',
    ops: ['clients.upgrade.preview', 'clients.upgrade', 'jobs.show'],
    async run(context) {
      const { call, confirm, values, positionals: [client] } = context;
      const plan = await call('clients.upgrade.preview', { client });
      if (values.plan) return plan;
      let restart = Boolean(values['allow-restart']);
      if (plan.requiresQuit) {
        await confirm('请先保存工作。升级前需要关闭正在运行的应用并在升级后重启，是否继续？', 'allow-restart');
        restart = true;
      }
      await confirm(`升级 ${client}：${plan.currentVersion} → ${plan.version}（${plan.target}）？`);
      const job = await call('clients.upgrade', { client, revision: plan.revision, restart, confirm: true });
      return follow(context, { job });
    },
    format: resultLabel,
  },
  'clients backups': { ...clientArg, help: '查看可恢复的备份', ops: ['clients.backups'],
    run: ({ call, positionals: [client] }) => call('clients.backups', { client }) },
  'clients restore': {
    args: '<client> <backup-id>', help: '预览或恢复受管字段，不自动重启', flags: 'plan confirm',
    ops: ['clients.restore.preview', 'clients.restore'],
    async run({ call, values, confirm, positionals: [client, backupId] }) {
      const plan = await call('clients.restore.preview', { client, backupId });
      if (values.plan) return plan;
      await confirm(`${plan.targetPath}\n${plan.diffPreview}\n先备份当前配置，再恢复以上字段？`);
      return call('clients.restore', { client, backupId, confirm: true,
        expectedCurrentHash: plan.currentHash, expectedBackupHash: plan.backupHash });
    },
  },
  'clients vscode-models': { help: '查看 VS Code 所需的模型配置（不含密钥）', flags: `${scope} refresh`,
    ops: ['clients.vscode.models'], run: ({ call, values }) =>
      call('clients.vscode.models', { ...target(values), provider: values.provider ?? 'unified', refresh: values.refresh }) },
  'clients verify': {
    args: 'vscode', help: '检测已有的 VS Code 配置并加入列表', flags: `${scope} confirm`, ops: ['clients.verify'],
    async run({ call, confirm, values, positionals: [client] }) {
      if (client !== 'vscode') throw new ProxyError('INVALID_CLIENT', 400);
      await confirm('检测 VS Code 配置并加入个人列表？');
      const supplier = target(values);
      return call('clients.verify', { client, confirm: true, supplier: supplier.provider ? supplier : undefined });
    },
  },
  'clients api': { help: '查看通用 API 地址和密钥位置，不显示密钥', ops: ['overview'],
    async run({ call }) {
      const { gateway, storage } = await call('overview');
      return { baseUrl: `${gateway.url}/v1`, directory: storage.stateDirectory, keyFile: 'proxy.key', model: 'provider/account/model' };
    } },
  'jobs list': { help: '查看最近的接入任务', ops: ['jobs.list'], run: ({ call }) => call('jobs.list'),
    format: result => result.data.map(jobLine).join('\n') || '暂无接入任务。' },
  'jobs watch': { args: '<job-id>', help: '跟踪进度，退出查看不会取消任务', ops: ['jobs.show'],
    run: context => watch(context, context.positionals[0]), format: jobLine },
  'jobs cancel': {
    args: '<job-id>', help: '请求取消仍可安全中止的接入任务', flags: 'confirm', ops: ['jobs.cancel'],
    async run({ call, confirm, positionals: [jobId] }) {
      await confirm(`取消安装任务 ${jobId}？`);
      return call('jobs.cancel', { jobId });
    },
    format: jobLine,
  },
};
