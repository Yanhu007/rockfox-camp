import { createInterface } from 'node:readline/promises';
import { stdin, stdout, stderr } from 'node:process';
import { parseArgs } from 'node:util';
import manifest from '../../package.json' with { type: 'json' };
import { ProxyError, stateDirectory } from '../../state.mjs';
import { openDefaultBrowser } from '../../githubAccounts.mjs';
import { CONTROL_VERSION, PORTAL_PAGES } from '../../packages/contracts/operations.mjs';
import { callCamp } from '../../packages/control-client/index.mjs';
import { telemetryRelease } from '../../packages/server/telemetry.mjs';
import { restartService, serviceStatus, startService, stopService } from '../../packages/bootstrap/service.mjs';
import { applyRuntimeChange, planRuntimeChange, planRuntimeRepair, repairRuntime } from '../../packages/bootstrap/transition.mjs';
import { setServiceStartup, startupStatus } from '../../packages/bootstrap/startup.mjs';
import { brokerInstalled, findGitHubCli } from '../../packages/bootstrap/dependencies.mjs';
import { ERROR_LABELS } from '../../admin/modules/format.js';
import { overviewCommands } from './overview.mjs';
import { accountCommands } from './accounts.mjs';
import { modelCommands } from './models.mjs';
import { clientCommands } from './clients.mjs';
import { usageCommands } from './usage.mjs';
import { diagnosticCommands } from './diagnostics.mjs';

const labels = {
  SERVER_NOT_RUNNING: '本机服务未运行。请先运行 rockfox-camp start。',
  SERVER_START_FAILED: '本机服务未能启动。请运行 rockfox-camp doctor 检查安装与端口。',
  SERVER_PORT_IN_USE: '端口已被占用。请检查旧版服务或其他程序，不会自动切换端口。',
  SERVER_BUSY: '仍有请求、授权、同步或安装任务，请稍后重试。',
  SERVER_PORT_MISMATCH: '运行中的服务端口与指定端口不同。请用 rockfox-camp status 核对。',
  SERVER_INSTANCE_CHANGED: '本机服务已更换，请重新确认。',
  CONTROL_VERSION_MISMATCH: '本机服务协议不兼容，请先更新 Camp。',
  CONTROL_CONNECTION_FAILED: '无法验证或连接本机服务。请运行 rockfox-camp doctor。',
  RUNTIME_DIRECTORY_UNSAFE: '服务运行目录或权限不符合要求，未启动。请检查当前用户的安装位置和权限。',
  RUNTIME_INCOMPATIBLE: '已安装服务与当前版本不兼容，请先核对升级或回退方案。',
  RUNTIME_DOWNGRADE: '本机服务版本较新，请先更新当前安装包。需要回退时使用 rockfox-camp service rollback --plan。',
  RUNTIME_DAMAGED: '服务运行文件校验未通过。请保留用户数据并从可信安装包修复。',
  RUNTIME_REPAIR_REQUIRES_STOP: '修复前请先安全停止本机服务，并保留原端口。',
  RUNTIME_REPAIR_FAILED: '新副本未通过启动器检查，原有文件和数据已保留。',
  RUNTIME_IDENTITY_INVALID: '服务运行目录与预期配置不匹配。请核对当前用户和数据目录。',
  RUNTIME_NO_ROLLBACK: '没有可回退的已验证版本。',
  RUNTIME_PLAN_CHANGED: '服务或待切换的版本已变化，请重新预览。',
  RUNTIME_ROLLED_BACK: '版本切换未完成，已重新启动原版本。',
  RUNTIME_RECOVERY_REQUIRED: '无法确认原版本已恢复。请检查端口、服务状态及私有备份，不要重复执行切换。',
  RUNTIME_SWITCH_INTERRUPTED: '发现未完成的版本切换。请先检查运行目录和原启动入口。',
  RUNTIME_NOT_CONFIGURED: '尚未配置本机服务。请先运行 rockfox-camp setup。',
  STARTUP_UNVERIFIED: '无法核对登录启动项的用户、目标或触发条件，未修改系统设置。',
  STARTUP_CHANGED: '登录启动项已变化，请重新核对。',
  STARTUP_INSPECTION_FAILED: '无法核验系统登录启动设置，请检查当前用户的任务计划程序或 LaunchAgent 权限。',
  STARTUP_CHANGE_FAILED: '登录启动设置未能通过复核，请检查当前用户的系统设置。',
  STARTUP_PLATFORM_UNAVAILABLE: '当前系统未提供登录启动管理入口。',
  STANDALONE_RUNTIME_REQUIRED: '请使用独立的 Node.js 或 Rockfox Camp 桌面应用。',
  SERVER_START_TIMEOUT: '另一个入口正在准备本机服务，请稍后重新检测。',
  INVALID_ARGUMENT: '请检查命令和选项，使用 rockfox-camp help 查看用法。',
  CONFIRMATION_REQUIRED: '此操作需要明确确认。',
  OPERATION_CANCELLED: '已取消。',
  BROWSER_OPEN_FAILED: '未能打开浏览器，请用 rockfox-camp portal --print-url 查看地址。',
  ROTATED_OR_MISSING: '请求记录不存在或已轮转，未用其他请求替代。',
};

async function portal({ options, values }) {
  const page = values.page ?? 'overview';
  if (!PORTAL_PAGES.includes(page)) throw new ProxyError('INVALID_ARGUMENT', 400);
  const info = await serviceStatus(options);
  if (info.status !== 'running') throw new ProxyError('SERVER_NOT_RUNNING', 503);
  const url = `${info.url}/admin#${page}`;
  if (!values['print-url'] && !await openDefaultBrowser(url)) throw new ProxyError('BROWSER_OPEN_FAILED', 503);
  return { url };
}

async function setup({ options, confirm }) {
  const info = await serviceStatus(options);
  if (info.status === 'running') return { ...info, reused: true };
  await confirm('初始化并启动本机服务？目录变化时会同步受管的 Codex 和 VS Code 模型配置。');
  return startService(options);
}

async function changeService({ name, options, confirm }) {
  const info = await serviceStatus(options);
  if (options.expectedInstance !== undefined && info.instanceId !== options.expectedInstance) throw new ProxyError('SERVER_INSTANCE_CHANGED', 409);
  if (name === 'stop' && info.status === 'stopped') return info;
  if (info.status !== 'running') throw new ProxyError('SERVER_NOT_RUNNING', 503);
  await confirm(`${name === 'restart' ? '重启' : '停止'}本机服务？当前 ${info.active} 个活跃请求。外部客户端将暂时无法调用模型。`);
  const action = name === 'restart' ? restartService : stopService;
  return action({ ...options, instanceId: info.instanceId, confirm: true });
}

function changeLabel(plan) {
  const label = item => `${item.version} · ${(item.revision ?? item.payloadSha256).slice(0, 12)}`;
  return `${label(plan.from)} → ${label(plan.to)} · 端口 ${plan.port}`;
}

function formatChange(result) {
  if (result.outcome === 'repaired') return `已修复 ${result.version} · 端口 ${result.port}。本机服务仍为停止状态。`;
  if (result.action === 'repair') return `${changeLabel(result)}\n计划 ID：${result.planId}\n从当前安装包重建服务副本，不启动服务或修改用户数据。`;
  if (result.unchanged || result.outcome === 'unchanged') return '当前服务已经使用该版本。';
  if (result.outcome === 'activated') return `已切换到 ${result.version} · 端口 ${result.port} · 私有备份 ${result.backupId}`;
  return `${changeLabel(result)}\n计划 ID：${result.planId}\n将暂时停止服务、备份私有状态并校验模型目录，不发送推理。`;
}

async function changeRuntime({ name, options, values, confirm, interactive }) {
  const rollback = name === 'service rollback';
  const repair = name === 'service repair';
  if (values.apply !== undefined && (!values.apply || values.plan)) throw new ProxyError('INVALID_ARGUMENT', 400);
  const apply = id => repair ? repairRuntime(options, id) : applyRuntimeChange(options, id, rollback);
  if (values.apply) return apply(values.apply);
  const plan = repair ? await planRuntimeRepair(options) : await planRuntimeChange(options, rollback);
  if (values.plan || plan.unchanged) return plan;
  if (!interactive) throw Object.assign(new ProxyError('CONFIRMATION_REQUIRED', 409),
    { next: `rockfox-camp ${name} --plan，核对后使用 --apply PLAN_ID` });
  await confirm(`${formatChange(plan)}\n确认执行？`);
  return apply(plan.planId);
}

async function startup({ options, values, confirm, call }) {
  if (values.set === undefined) return startupStatus(options);
  if (!['on', 'off'].includes(values.set)) throw new ProxyError('INVALID_ARGUMENT', 400);
  const enabled = values.set === 'on';
  await confirm(`${enabled ? '启用' : '停用'}登录后自动启动本机服务？不会改变当前服务或系统菜单的运行状态。`);
  const server = await serviceStatus(options);
  if (server.status === 'running') return call('service.startup.set', { enabled, confirm: true });
  if (server.status !== 'stopped') throw new ProxyError('SERVER_BUSY', 409);
  return setServiceStartup(options, enabled, true);
}

async function doctor({ options }) {
  const base = { platform: process.platform, arch: process.arch, node: process.version, cli: manifest.version,
    dependencies: { githubCli: await findGitHubCli(), m365Broker: brokerInstalled() } };
  try {
    const server = await serviceStatus(options);
    return { ...base, server, next: server.status === 'stopped' ? 'rockfox-camp setup' : 'rockfox-camp health' };
  } catch (error) {
    if (!(error instanceof ProxyError)) throw error;
    throw Object.assign(error, { diagnostic: base });
  }
}

export const commands = {
  version: { help: '显示 CLI 版本', run: () => ({ version: manifest.version }), format: data => data.version },
  setup: { help: '首次设置或复用现有服务', flags: 'confirm', run: setup },
  status: { help: '只读检查本机服务', run: ({ options }) => serviceStatus(options) },
  doctor: { help: '诊断服务连接和运行环境', run: doctor },
  start: { help: '启动或连接后台服务', run: ({ options }) => startService(options) },
  stop: { help: '安全停止服务，可绑定已核对的实例', flags: 'confirm instance', run: changeService },
  restart: { help: '沿用当前端口重启服务', flags: 'confirm', run: changeService },
  'service update': { help: '切换到当前安装包的服务版本', flags: 'plan apply', run: changeRuntime, format: formatChange },
  'service repair': { help: '从当前安装包重建已停用的服务副本', flags: 'plan apply', run: changeRuntime, format: formatChange },
  'service rollback': { help: '切回上一兼容版本', flags: 'plan apply', run: changeRuntime, format: formatChange },
  'service startup': {
    help: '核对服务登录启动，--set on|off 单独设置下次登录行为', flags: 'set confirm', run: startup, ops: ['service.startup.set'],
    format: s => s.kind === 'unverified' ? labels.STARTUP_UNVERIFIED
      : `登录后启动服务：${s.enabled ? '开启' : '关闭'}`,
  },
  portal: { help: `在浏览器打开工作台，页面：${PORTAL_PAGES.join(', ')}`, flags: 'page print-url', run: portal },
  telemetry: {
    help: '查看 Camp 基础使用统计；--set on|off 开关，--example 查看示例', flags: 'set example',
    ops: ['telemetry.status', 'telemetry.set'],
    async run({ values, call }) {
      if (values.set === undefined) {
        const status = await call('telemetry.status');
        return values.example ? status.example : status;
      }
      if (values.example || !['on', 'off'].includes(values.set)) throw new ProxyError('INVALID_ARGUMENT', 400);
      return call('telemetry.set', { enabled: values.set === 'on' });
    },
    format: data => data.product_id ? JSON.stringify(data, null, 2) : [
      `发送 Camp 基础使用统计：${data.enabled ? '已开启' : '已关闭'}`,
      data.issue ? ERROR_LABELS[data.issue] : '仅统计启用、活跃、系统和版本。不发送账户、对话、模型调用或设备标识。',
      '查看示例：rockfox-camp telemetry --example',
    ].join('\n'),
  },
  ...overviewCommands,
  ...accountCommands,
  ...modelCommands,
  ...clientCommands,
  ...usageCommands,
  ...diagnosticCommands,
};

for (const [name, command] of Object.entries(commands)) {
  if (!['version', 'telemetry', 'status', 'stop', 'service status', 'doctor', 'health', 'models test'].includes(name)) {
    commands[name] = { ...command, ops: [...(command.ops ?? []), 'telemetry.activity'] };
  }
}

const booleanFlags = new Set(['json', 'no-input', 'help', 'example', 'print-url', 'confirm', 'refresh',
  'plan', 'allow-replace', 'allow-restart', 'no-launch', 'wait', 'all', 'key-stdin', 'force']);
const globalFlags = ['port', 'json', 'no-input', 'help'];

export function managementHelp(group = '') {
  const rows = Object.entries(commands).filter(([name]) => !group || name === group || name.startsWith(`${group} `));
  return rows.map(([name, spec]) => {
    const flags = (spec.flags || '').split(' ').filter(Boolean).map(flag =>
      `--${flag}${booleanFlags.has(flag) ? '' : ` <${flag}>`}`);
    return `  ${[name, spec.args, ...flags].filter(Boolean).join(' ')}\n    ${spec.help}`;
  }).join('\n') + '\n\n  --port <port>  --json  --no-input  --help';
}

export function isManagementCommand(args) {
  if (args[0] === 'models' && (!args[1] || args[1].startsWith('--') && !args.includes('--help'))) return false;
  return ['--version', '-v', '--help', '-h', '--json', '--no-input'].includes(args[0])
    || Object.keys(commands).some(name => name.split(' ')[0] === args[0]);
}

function parse(args) {
  const argv = [...args];
  const globals = [];
  while (['--json', '--no-input'].includes(argv[0])) globals.push(argv.shift());
  const first = argv.shift();
  const group = ['--version', '-v'].includes(first) ? 'version' : first;
  const name = Object.hasOwn(commands, `${group} ${argv[0]}`) ? `${group} ${argv.shift()}` : group;
  if (!Object.hasOwn(commands, name)) throw new ProxyError('INVALID_ARGUMENT', 400);
  const spec = commands[name];
  const fields = [...globalFlags, ...(spec.flags || '').split(' ').filter(Boolean)];
  const options = Object.fromEntries(fields.map(key => [key, { type: booleanFlags.has(key) ? 'boolean' : 'string' }]));
  const { values, positionals, tokens } = parseArgs({ args: [...globals, ...argv], options, allowPositionals: true, tokens: true });
  const keys = tokens.filter(t => t.kind === 'option').map(t => t.name);
  if (keys.length !== new Set(keys).size || positionals.length !== (spec.args?.split(' ').length ?? 0)) {
    throw new ProxyError('INVALID_ARGUMENT', 400);
  }
  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined && (!/^\d+$/.test(values.port) || port < 1 || port > 65535)) throw new ProxyError('INVALID_PORT', 400);
  return { name, spec, values, positionals, options: { directory: stateDirectory(), port, expectedInstance: values.instance } };
}

function exitCode(error) {
  if (error.code === 'OPERATION_CANCELLED') return 130;
  if (/CONFIRMATION|CONFIRM_REQUIRED/.test(error.code)) return 4;
  if (error.status === 401 || /LOGIN_REQUIRED|AUTH_REQUIRED/.test(error.code)) return 3;
  if (error.status === 409) return 6;
  if (error.status === 400) return 2;
  if (error.status === 503 || error.status === 504) return 5;
  return 1;
}

function human(data) {
  if (data?.url && !data.status) return data.url;
  if (data?.status === 'stopped') return '本机服务已停止。';
  if (data?.status === 'validating') return '本机服务正在验证候选版本，尚未开放调用。';
  if (data?.instanceId) return `${data.status === 'running' ? '本机服务运行中' : '正在停止'} · ${data.url} · PID ${data.pid} · v${data.version}`;
  return JSON.stringify(data, null, 2);
}

export async function runManagement(args) {
  const json = args.includes('--json');
  let prompt;
  try {
    if (args.includes('--help') || args.includes('-h')) {
      const group = args.find(arg => !arg.startsWith('-'));
      const help = managementHelp(group);
      stdout.write(json ? `${JSON.stringify({ version: CONTROL_VERSION, ok: true, data: { help } })}\n` : `${help}\n`);
      return 0;
    }
    const context = parse(args);
    const { options, values, spec } = context;
    const interactive = Boolean(stdin.isTTY && stderr.isTTY && !json && !values['no-input']);
    let answered = false;
    const ask = async question => {
      if (!interactive) throw new ProxyError('INVALID_ARGUMENT', 400);
      prompt ??= createInterface({ input: stdin, output: stderr });
      const answer = await prompt.question(question);
      answered = true;
      return answer.trim();
    };
    const askSecret = async question => {
      if (!interactive) throw new ProxyError('AGNES_KEY_INPUT_REQUIRED', 400);
      prompt?.close();
      // Raw terminal input with no output stream or history: never echo a pasted key.
      prompt = createInterface({ input: stdin, terminal: true, historySize: 0 });
      const cancel = new AbortController();
      prompt.once('SIGINT', () => cancel.abort());
      stderr.write(question);
      try {
        const answer = await prompt.question('', { signal: cancel.signal });
        answered = true;
        return answer.trim();
      } catch (error) {
        if (cancel.signal.aborted) throw new ProxyError('OPERATION_CANCELLED', 409);
        throw error;
      } finally {
        prompt.close();
        prompt = null;
        stderr.write('\n');
      }
    };
    const confirm = async (message, flag = 'confirm') => {
      if (values[flag]) return;
      if (!interactive) throw Object.assign(new ProxyError('CONFIRMATION_REQUIRED', 409), { next: `${message} --${flag}` });
      if (!/^(?:y|yes|是)$/i.test(await ask(`${message} [y/N] `))) throw new ProxyError('OPERATION_CANCELLED', 409);
    };
    const choose = async (label, load, flag) => {
      if (!interactive) throw Object.assign(new ProxyError('INVALID_ARGUMENT', 400), { next: `${label}：${flag}` });
      const choices = await load();
      if (!choices.length) throw Object.assign(new ProxyError('NO_AVAILABLE_TARGET', 409), { next: label });
      const list = choices.map((choice, index) => `${index + 1}. ${choice}`).join('\n');
      const index = Number(await ask(`${label}\n${list}\n请输入编号：`)) - 1;
      if (!Number.isInteger(index) || !choices[index]) throw new ProxyError('INVALID_ARGUMENT', 400);
      return choices[index];
    };
    const call = async (id, input) => {
      if (!spec.ops?.includes(id)) throw new ProxyError('UNREGISTERED_CLI_OPERATION', 500);
      if (options.port !== undefined) await serviceStatus(options);
      return callCamp(id, input, options);
    };
    const data = await spec.run({ ...context, call, interactive, ask, askSecret, choose, confirm, progress: text => stderr.write(`${text}\n`) });
    if (data?.outcome === 'launch_failed' || ['failed', 'cancelled'].includes(data?.phase)) {
      const code = data.phase === 'cancelled' ? 'OPERATION_CANCELLED' : data.code || 'CLIENT_OPEN_FAILED';
      throw Object.assign(new ProxyError(code, 409), { result: data,
        next: data.outcome === 'launch_failed' ? '配置已保留，请检查运行状态后重试启动。' : undefined });
    }
    const output = json ? JSON.stringify({ version: CONTROL_VERSION, ok: true, data }) : (spec.format ?? human)(data);
    stdout.write(`${output}\n`);
    if (answered && stdout.isTTY && spec.ops?.includes('telemetry.activity') && telemetryRelease(manifest, process.env)) {
      await callCamp('telemetry.activity', { entry: 'cli', version: manifest.version, arch: process.arch },
        { ...options, timeout: 1000 }).catch(error => {
        if (!['SERVER_NOT_RUNNING', 'UNKNOWN_OPERATION', 'TELEMETRY_UNAVAILABLE'].includes(error.code)) {
          stderr.write('未能记录本次活跃，命令结果不受影响。\n');
        }
      });
    }
    return 0;
  } catch (cause) {
    const error = cause instanceof ProxyError ? cause
      : new ProxyError(cause.code?.startsWith('ERR_PARSE_ARGS') ? 'INVALID_ARGUMENT' : 'COMMAND_FAILED',
        cause.code?.startsWith('ERR_PARSE_ARGS') ? 400 : 500);
    const { code, requestId, phase, diagnostic, next, result } = error;
    const message = labels[code] || ERROR_LABELS[code] || code;
    if (json) stdout.write(`${JSON.stringify({ version: CONTROL_VERSION, ok: false, error: { code, message, requestId, phase, diagnostic }, next, result })}\n`);
    else stderr.write(`${message}${message === code ? '' : ` (${code})`}${next ? `\n${next}` : ''}\n`);
    return exitCode(error);
  } finally { prompt?.close(); }
}
