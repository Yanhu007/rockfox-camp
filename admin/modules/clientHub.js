import { codeBlock, emptyState, errorMessage, esc, formatBytes, icon, logDetailRow } from './format.js';
import { clientEntries, clientModelList, clientModelPicker } from './clients.js';

const kinds = { desktop: '桌面应用', cli: 'CLI', ide: 'IDE / 扩展' };
const statuses = {
  installed: '已安装', missing: '未安装', incompatible: '版本不兼容', unknown: '未检测',
  unsupported: '当前平台不支持', error: '检测失败',
};
const phases = {
  pending: '准备安装', downloading: '下载安装包', verifying: '校验完整性与签名', installing: '安装客户端',
  inspecting: '复检安装状态', configuring: '配置网关并启动', completed: '已完成', failed: '接入未完成', cancelled: '安装已取消',
};
const phaseHints = {
  pending: '正在准备下载与安装环境…',
  downloading: '正在从官方渠道安全下载安装包…',
  verifying: '正在核验文件摘要与官方数字签名…',
  installing: '正在安装，请留意系统授权提示。完成后会自动检测，请勿关闭网关。',
  inspecting: '正在核对安装位置、版本号与签名状态…',
  configuring: '正在写入本机网关配置并应用启动选项…',
};
const stepOrder = [
  ['downloading', '下载官方安装包', '从官方源流式下载'],
  ['verifying', '校验摘要与签名', '核验 SHA 摘要与发布者签名'],
  ['installing', '安装客户端', '按系统提示完成授权'],
  ['inspecting', '复检安装状态', '确认可执行文件与版本号'],
  ['configuring', '写入配置并启动', '绑定本机网关并按选定方式启动'],
];

function isActive(job) {
  return job && !['completed', 'failed', 'cancelled'].includes(job.phase);
}

function formatElapsed(startedAt) {
  if (!Number.isFinite(startedAt)) return '';
  const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  if (seconds < 60) return `已用 ${seconds} 秒`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `已用 ${m} 分 ${String(s).padStart(2, '0')} 秒`;
}

function formatProgressSummary(job) {
  const p = job?.progress;
  if (!p) return '';
  if (job.phase === 'downloading') {
    const parts = [];
    if (p.bytes > 0 || p.totalBytes) {
      parts.push(p.totalBytes ? `${formatBytes(p.bytes)} / ${formatBytes(p.totalBytes)}` : formatBytes(p.bytes));
    }
    if (p.speedBps > 0) parts.push(`${formatBytes(p.speedBps)}/s`);
    if (!p.totalBytes) parts.push(formatElapsed(p.startedAt));
    return parts.join(' · ');
  }
  return formatElapsed(p.phaseStartedAt || p.startedAt);
}

function renderJobProgress(job, clientName) {
  const p = job.progress || {};
  const hasPercent = job.phase === 'downloading' && p.totalBytes > 0 && Number.isFinite(p.percent);
  const steps = job.connect ? stepOrder : stepOrder.slice(0, 4);
  const activeIndex = steps.findIndex(([key]) => key === job.phase);
  const metric = hasPercent ? `${p.percent}%` : formatElapsed(p.startedAt);
  const detail = formatProgressSummary(job);
  const bar = hasPercent
    ? `<div class="hub-progress-bar" style="width:${p.percent}%"></div>`
    : '<div class="hub-progress-bar indeterminate"></div>';
  const timeline = steps.map(([key, label, desc], index) => {
    const state = activeIndex < 0 ? (index === 0 ? 'active' : 'pending')
      : index < activeIndex ? 'done' : index === activeIndex ? 'active' : 'pending';
    const sub = state === 'active' && key === 'downloading' && detail ? detail : desc;
    const badge = state === 'done' ? icon('check') : state === 'active' ? '<span class="hub-step-pulse"></span>' : '<span class="hub-step-dot"></span>';
    return `<li class="hub-timeline-item" data-state="${state}">
      <span class="hub-timeline-mark" aria-hidden="true">${badge}</span>
      <div class="hub-timeline-text"><strong>${esc(label)}</strong><span>${esc(sub)}</span></div>
    </li>`;
  }).join('');
  return `<div class="hub-progress-card" role="status" aria-live="polite">
      <div class="hub-progress-head">
        <div>
          <strong>${esc(phases[job.phase] || '处理中')}</strong>
          <p>${esc(clientName)} ${esc(job.version || '')}</p>
        </div>
        ${metric ? `<span class="hub-progress-metric">${esc(metric)}</span>` : ''}
      </div>
      <div class="hub-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" ${hasPercent ? `aria-valuenow="${p.percent}"` : ''}>
        ${bar}
      </div>
      <div class="hub-progress-meta">
        <span>${esc(phaseHints[job.phase] || '')}</span>
        ${detail && hasPercent ? `<span class="mono">${esc(detail)}</span>` : ''}
      </div>
    </div>
    <ol class="hub-timeline">${timeline}</ol>
    <p class="field-note">任务在本地网关后台执行，关闭此面板后仍会继续，顶部状态栏可随时查看进度。</p>`;
}

export function installationLabel(member) {
  const { status, version } = member.installation;
  if (isActive(member.job) || (member.job && status !== 'installed' && member.job.phase !== 'completed')) {
    const p = member.job.progress;
    const pct = member.job.phase === 'downloading' && Number.isFinite(p?.percent) ? ` ${p.percent}%` : '';
    return `${phases[member.job.phase]}${pct}`;
  }
  return [statuses[status], version].filter(Boolean).join(' · ');
}

export function jobSummary(job) {
  const name = { codex: 'ChatGPT / Codex', 'codex-cli': 'Codex CLI', claude: 'Claude Desktop',
    'claude-code': 'Claude Code', vscode: 'VS Code',
    'antigravity-app': 'Google Antigravity App', 'antigravity-cli': 'Google Antigravity CLI' }[job.client];
  const p = job.progress;
  const hasPercent = job.phase === 'downloading' && p?.totalBytes > 0 && Number.isFinite(p.percent);
  const summary = formatProgressSummary(job);
  const phase = job.outcome === 'launch_failed' ? '已配置，启动失败'
    : job.mode === 'upgrade' && job.phase === 'completed' ? '升级完成'
      : job.mode === 'upgrade' && job.phase === 'installing' ? '正在升级'
        : phases[job.phase];
  const label = `${name} · ${phase}${hasPercent ? ` ${p.percent}%` : ''}${summary ? `（${summary}）` : ''}`;
  return { label, hasPercent, active: Boolean(isActive(job)) };
}

export function pendingConnection(hub) {
  const job = hub.job;
  if (!job || hub.members.some(item => item.id === job.client) || job.phase === 'cancelled') return '';
  const { label, hasPercent } = jobSummary(job);
  const p = job.progress;
  const miniBar = isActive(job)
    ? `<div class="hub-progress-track mini">${hasPercent ? `<div class="hub-progress-bar" style="width:${p.percent}%"></div>` : '<div class="hub-progress-bar indeterminate"></div>'}</div>`
    : '';
  return `<div class="hub-inline callout hub-banner-progress">
    <div class="hub-banner-info"><span>${esc(label)}</span>${miniBar}</div>
    <button class="button small secondary" data-action="hub-resume" data-client="${esc(job.client)}">${isActive(job) ? '查看进度' : '继续接入'}</button></div>`;
}

export function createHubUI({ store, elements, api, post, openDrawer, closeDrawer, renderCurrent, configure, isComposing,
  showToast, loadState, navigate, ensureModels, openClientDetails, openProviderLoginDrawer, refreshClientRows, clientSupplierRoutes }) {
  const path = '/admin/api/clients';
  let search;
  let selected;
  let timer;
  let plan;
  let retryPreview;
  let request = 0;
  let refreshing = false;
  let refreshPending = false;
  let probeController = new AbortController();
  window.addEventListener('pagehide', () => probeController.abort());
  window.addEventListener('pageshow', event => {
    if (event.persisted) probeController = new AbortController();
  });
  const probe = (id, signal = probeController.signal) => post(`${path}/inspect`, { client: id }, { signal });
  const current = seq => store.drawerSeq === seq && !elements.drawerLayer.hidden;
  const back = '<button class="button secondary" data-action="hub-back">返回目录</button>';
  const cancel = '<button class="button secondary" data-action="close-drawer">取消</button>';
  const previous = () => search ? back : cancel;
  const command = (action, label, secondary = false, client) =>
    `<button class="button${secondary ? ' secondary' : ''}" data-action="hub-${action}"${client ? ` data-client="${esc(client)}"` : ''}>${label}</button>`;

  function stop() {
    clearTimeout(timer);
    retryPreview = null;
    elements.drawerLayer.querySelector('.hub-navigation')?.remove();
    request++;
    search = selected = plan = null;
  }

  function show(title, body, footer = previous()) {
    const seq = ++store.drawerSeq;
    openDrawer({ title, eyebrow: selected?.name || '客户端接入', body, footer });
    elements.drawerBody.scrollTop = 0;
    return seq;
  }

  async function results(append = false) {
    const seq = ++request;
    const box = elements.drawerBody.querySelector('#clientResults');
    if (!box) return;
    if (!append) box.innerHTML = '<p role="status">正在查询目录…</p>';
    const query = new URLSearchParams({ q: search.q, kind: search.kind, all: search.all,
      cursor: append ? search.next : 0 });
    try {
      const result = await api(`${path}/catalog?${query}`);
      if (seq !== request || !box.isConnected) return;
      search.entries = append ? [...search.entries, ...result.entries] : result.entries;
      search.next = result.next;
      renderResults(box);
    } catch (error) {
      if (seq !== request || !box.isConnected) return;
      box.innerHTML = emptyState('无法加载客户端目录', errorMessage(error),
        command('retry-catalog', '重试加载'), true);
    }
  }

  function optionState(item) {
    if (!item.supported) return statuses.unsupported;
    const inspection = installationLabel(item);
    const next = item.added ? '已添加'
      : item.installation.status === 'installed' ? item.installation.capabilities?.start ? '配置可用 · 启动受限'
        : item.id === 'vscode' ? '配置指引' : '可配置'
        : item.installation.status === 'missing' ? item.automatic ? '支持自动安装' : '手动安装'
          : '选择后检测';
    return `${esc(inspection)}<small>${next}</small>`;
  }

  function renderResults(box) {
    box.innerHTML = search.entries.map(item => {
      const logo = item.id.startsWith('antigravity-') ? 'antigravity' : item.id === 'codex-cli' ? 'codex' : item.id === 'claude-code' ? 'claude' : item.id;
      return `<button class="hub-option" data-action="hub-select" data-client="${esc(item.id)}" ${item.supported || item.added ? '' : 'disabled'}>
        <span class="client-logo">${icon(`client-${esc(logo)}`)}</span>
        <span><strong>${esc(item.name)}</strong><small>${esc(item.publisher)} · ${esc(kinds[item.kind])}</small></span>
        <span class="hub-option-state">${optionState(item)}</span>${icon('chevron')}</button>`;
    }).join('') || emptyState('未找到匹配的客户端', '可尝试其他名称，或使用通用 API 接入。', command('manual', '通用 API 接入', true), true);
    if (search.next) box.insertAdjacentHTML('beforeend', command('more', '加载更多', true));
  }

  function catalog(restore = false) {
    clearTimeout(timer);
    elements.drawerLayer.querySelector('.hub-navigation')?.remove();
    selected = null;
    if (!restore) search = { q: '', kind: '', all: false };
    const seq = show('添加客户端', `<div class="hub-filters">
      <label class="search-box">${icon('search')}<input id="clientSearch" type="search" maxlength="128" aria-label="搜索客户端" placeholder="搜索名称、发布方或命令，如 ${store.snapshot.gateway.platform === 'win32' ? 'Codex' : 'agy'}" value="${esc(search.q)}"></label>
      <select id="clientKind" aria-label="客户端类型"><option value="">全部类型</option>${Object.entries(kinds).map(([id, text]) =>
        `<option value="${id}" ${id === search.kind ? 'selected' : ''}>${text}</option>`).join('')}</select>
      <label><input type="checkbox" id="clientAllPlatforms" ${search.all ? 'checked' : ''}> 所有平台</label>
      </div><div id="clientResults" aria-live="polite"></div>`, cancel);
    const body = elements.drawerBody;
    const field = body.querySelector('#clientSearch');
    const filter = event => {
      if (!current(seq) || isComposing(event) || search.q === field.value) return;
      search.q = field.value;
      results();
    };
    field.addEventListener('input', filter);
    field.addEventListener('compositionend', filter);
    body.querySelector('#clientKind').onchange = event => { search.kind = event.target.value; results(); };
    body.querySelector('#clientAllPlatforms').onchange = event => { search.all = event.target.checked; results(); };
    body.onkeydown = event => {
      if (isComposing(event)) return;
      const buttons = [...body.querySelectorAll('.hub-option:not(:disabled)')];
      if (!buttons.length || (event.target !== field && !buttons.includes(event.target))) return;
      if (event.key === 'Enter' && event.target === field) {
        event.preventDefault();
        buttons[0].click();
      } else if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
        event.preventDefault();
        const index = buttons.indexOf(event.target) + (event.key === 'ArrowDown' ? 1 : -1);
        (index < 0 ? field : buttons[Math.min(index, buttons.length - 1)]).focus();
      }
    };
    if (restore && search.entries) renderResults(body.querySelector('#clientResults'));
    else results();
    const focused = restore && [...body.querySelectorAll('.hub-option')].find(item => item.dataset.client === search.focus);
    (focused || field).focus({ preventScroll: true });
    if (restore) body.scrollTop = search.scroll;
  }

  function updateMember(item) {
    if (search?.entries) search.entries = search.entries.map(entry => entry.id === item.id ? item : entry);
    const members = store.snapshot.clientHub.members;
    if (item.job) store.snapshot.clientHub.job = item.job;
    const index = members.findIndex(member => member.id === item.id);
    if (index !== -1) members[index] = { ...members[index], ...item };
    else if (item.added) members.push(item);
    if (store.view === 'clients') renderCurrent();
  }

  function showInstall(item) {
    const reason = item.installation.code || (item.job?.phase === 'failed' && item.job.code);
    const configurationError = clientEntries(store.snapshot).find(entry => entry.id === item.id)?.error;
    const blocked = ['ANTIGRAVITY_GATEWAY_CONFLICT', 'ANTIGRAVITY_MANAGED_SETTINGS_UNREADABLE'].includes(reason);
    show(installationLabel(item), `
      <p class="callout">${esc(reason ? errorMessage({ code: reason }) : item.installation.status === 'incompatible'
        ? '请从官方渠道更新客户端，退出旧版本后重新检测。' : '安装后重新检测，即可继续原来的配置流程。')}</p>
      ${configurationError ? `<p role="alert">检测到已有配置，但无法读取：${esc(errorMessage({ code: configurationError }))}</p>` : ''}
      ${blocked ? '<p>请联系管理员核对 admin_settings.json 和 AGY_LLM_GATEWAY_* 环境设置。不会覆盖已有策略。</p>' : ''}
      ${blocked ? '' : `<p><a href="${esc(item.url)}" target="_blank" rel="noopener noreferrer">前往 ${esc(item.publisher)} 官方${item.installation.status === 'incompatible' ? '更新' : '安装'}页面 ↗</a></p>`}
      ${item.id === 'vscode' ? '<p>请在 VS Code 中确认 GitHub Copilot 扩展已安装并启用。</p>' : ''}
      ${['missing', 'unknown'].includes(item.installation.status) ? command('configure', '手动配置', true) : ''}`,
    previous() + command('retry', '重新检测'));
  }

  function recovery(error, item) {
    const code = error.code || '';
    const model = {
      LIVE_CLAUDE_MESSAGES_MODEL_REQUIRED: 'Messages',
      LIVE_RESPONSES_MODEL_REQUIRED: 'Responses',
      ANTIGRAVITY_CHAT_MODEL_REQUIRED: 'Chat Completions',
      MODEL_NOT_FOUND: '所选',
    }[code];
    const auth = /LOGIN_REQUIRED|ACCOUNT_UNAVAILABLE|ACCOUNT_NOT_FOUND|ACCOUNT_CLASSIFICATION|HTTP_401|INVALID_PROVIDER_TOKEN/.test(code);
    const stale = /CATALOG|MODEL_CURSOR/.test(code);
    const target = retryPreview?.target || {};
    const reauth = auth && target.account && store.snapshot.providers.some(p => p.id === target.provider && p.supported && p.id !== 'github');
    const installed = item?.installation.status === 'installed';
    const title = model ? `当前没有可用的${model === '所选' ? '' : ` ${model} `}模型`
      : auth ? '请检查账户认证' : stale ? '模型目录暂不可用' : '暂时无法自动接入';
    const text = model ? '当前路由下没有匹配的模型。请刷新模型目录、切换路由或添加有权限的账户。'
      : auth ? '请到供应商连接页面登录或更新认证。' : stale ? '请先刷新模型目录，或检查异常账户。' : errorMessage(error);
    const technical = model || auth || stale;
    const actions = technical
      ? (reauth ? command('reauth', `更新认证 · ${esc(target.account)}`) : '')
        + command('accounts', auth || stale ? '管理账户' : '添加账户', !auth || reauth)
        + (auth ? '' : command('refresh-models', '刷新模型目录'))
      : command('retry', '重新检测') + command('settings', '系统信息', true);
    const targets = clientSupplierRoutes().filter(route => !item?.id.startsWith('antigravity-') || route.provider !== 'github');
    const currentRoute = targets.find(t => t.provider === target.provider && t.account === (target.account || null));
    const routeSwitch = item && item.id !== 'vscode' && targets.length
      ? `<label class="field"><span class="field-label">切换供应商重试</span><select id="hubRoute">
          ${currentRoute ? '' : '<option selected disabled value="">请选择其他供应商</option>'}
          ${targets.map((t, i) => `<option value="${i}" ${t === currentRoute ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}
        </select></label>` : '';
    show(title, `${installed ? `<p>${icon('check')} ${esc(item.name)} 已安装</p>` : ''}
      <p role="alert">${esc(text)}</p><div class="hub-inline" data-add-account="${Boolean(model)}">${actions}</div>
      ${routeSwitch}
      ${technical ? `<details class="hub-advanced"><summary>技术详情</summary><p>${esc(errorMessage(error))}</p></details>` : ''}
      ${item?.installation.status === 'missing' ? `<p><a href="${esc(item.url)}" target="_blank" rel="noopener noreferrer">官方安装指引 ↗</a></p>` : ''}`,
    previous() + (item?.id === 'vscode' ? command('configure', '配置指引', true) : ''));
    if (routeSwitch) {
      elements.drawerBody.onchange = event => {
        if (event.target.id === 'hubRoute' && event.target.value !== '') {
          return preview(targets[Number(event.target.value)], false, retryPreview?.launch);
        }
      };
    }
  }

  async function preview(target = {}, advanced = false, launchPreference) {
    const item = selected;
    const existing = clientEntries(store.snapshot).find(row => row.id === item.id);
    if (!target.provider && existing?.provider && existing.status === 'configured') {
      target = { provider: existing.provider, account: existing.providerAccount,
        model: existing.sessionClient ? store.snapshot.antigravity.find(row => row.client === existing.sessionClient)?.saved?.model : undefined };
    }
    retryPreview = { target, advanced, launch: launchPreference };
    const seq = show('正在准备接入', '<p role="status">正在核对安装条件、当前配置和可用模型…</p>');
    plan = null;
    const targets = clientSupplierRoutes().filter(route => !item.id.startsWith('antigravity-') || route.provider !== 'github');
    const codex = item.id === 'codex' || item.id === 'codex-cli';
    try {
      const summary = await post(`${path}/connect/preview`, {
        client: item.id, provider: target.provider, account: target.account, model: target.model, launch: launchPreference,
      });
      if (!current(seq)) return;
      plan = summary;
      const { release, provider, account, model, choices, files, conflict, action, launch, issue, modelChange } = plan;
      if (!account && provider !== 'unified' && provider !== 'github'
        && !targets.some(t => t.provider === provider && t.account === null)) {
        targets.push({ provider, account: null, label: `${provider} · 跟随默认账户（当前配置）` });
      }
      const route = targets.find(t => t.provider === provider && t.account === account);
      if (plan.selectModel) {
        show('选择 Chat Completions 模型', `<p class="callout">当前路由有 ${choices.length} 个兼容模型，超过一次可提供的 32 个。请选择一个模型后继续接入。</p>
          ${clientModelPicker('hubModel', '可用模型', choices, null, { required: true })}`,
        previous());
        elements.drawerBody.onchange = event => {
          if (event.target.id === 'hubModel' && event.target.value) {
            return preview({ provider, account, model: event.target.value }, true, launchPreference);
          }
        };
        return;
      }
      const all = `全部 ${plan.modelCount} 个兼容的 ${codex ? 'Responses' : (item.id === 'claude' || item.id === 'claude-code') ? 'Messages' : 'Chat Completions'} 模型`;
      const mappedSingle = Boolean(plan.mappedModel);
      const mappedCatalog = Boolean(plan.mappedCatalog);
      const mapped = mappedSingle || mappedCatalog;
      const details = release ? `${logDetailRow('安装版本', `${item.publisher} · ${release.version}`)}
        ${logDetailRow('安装位置', release.target)}${logDetailRow('下载来源', new URL(release.url).hostname)}` : '';
      const next = action === 'restart' ? '重启应用' : action === 'session' ? '新建终端会话' : '启动应用';
      const step = (symbol, title, description) => `<li>${icon(symbol)}<div><strong>${esc(title)}</strong><p>${esc(description)}</p></div></li>`;
      const primaryLabel = !item.added || release ? '一键接入'
        : !launch ? (plan.unchanged ? '完成' : '保存配置')
          : action === 'restart' ? (plan.unchanged ? '确认重启' : '一键更新并重启')
            : action === 'session' ? (plan.unchanged ? '新建终端会话' : '一键更新并启动')
              : (plan.unchanged ? '启动应用' : '一键更新并启动');
      const body = `<label class="field"><span class="field-label">供应商</span><select id="hubRoute">
          ${route ? '' : '<option selected disabled>原路由</option>'}
          ${targets.map((t, i) => `<option value="${i}" ${t === route ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}
        </select></label>
      <ol class="hub-steps">
        ${step(release ? 'box' : 'check', release?.interactive ? '自动下载并打开官方安装程序' : release ? '自动下载安装' : '已安装',
          release ? `${item.publisher} · ${release.version} · ${release.platform?.startsWith('linux-') ? '校验固定摘要与架构' : '校验摘要与签名'}` : `${item.name} ${item.installation.version || ''}`)}
        ${step('sliders', plan.unchanged ? '沿用已有配置' : '自动备份并配置网关',
          `${route?.label || [provider, account].filter(Boolean).join(' / ')} · ${codex ? all : mappedSingle ? `兼容映射 → ${model}` : (model || all)}`)}
        ${step('bolt', launch ? next : '仅保存配置', launch
          ? (item.kind === 'cli' ? '不打断已有终端会话' : '完成后请在客户端发起一次对话')
          : issue ? errorMessage({ code: issue }) : !action ? '应用已运行，无需重启' : '不启动或重启应用')}
      </ol>
      ${release?.interactive ? '<p class="callout">请在 Claude 安装窗口按提示授权或选择不安装 Cowork。安装完成后，Camp 会自动检测并继续配置。</p>' : ''}
      ${mappedSingle ? `<p class="field-note">Claude Desktop 兼容模式：Sonnet、Opus、Haiku 三个档位均映射到真实模型 <strong>${esc(model)}</strong>（${provider === 'agnes' || String(model || '').startsWith('agnes/') ? '经本机 Chat Completions 适配层调用' : '经本机网关直接转发 Messages 请求'}，计为 1 个真实模型）。</p>` : ''}
      ${mappedCatalog ? `<p class="field-note">Claude Desktop 兼容模式：已将全部 <strong>${plan.modelCount}</strong> 个兼容模型映射为 Anthropic 兼容路由写入模型列表，可在 Claude Desktop 内直接切换。目录变化后需重新配置。</p>` : ''}
      ${plan.explicitModelList ? `<p class="field-note">Claude Desktop 启动时先检查 <strong>${esc(choices[0])}</strong>。Camp 会按真实 ID 写入完整列表，目录变化后需重新配置。</p>` : ''}
      ${modelChange ? `<p class="callout warning">原模型 ${esc(modelChange.previous)} 已不可用。确认接入后，默认模型将改为 ${esc(modelChange.next)}。</p>` : ''}
      ${release ? `<details class="hub-advanced"><summary>安装详情 · ${esc(release.target)}</summary>
        <dl class="key-value-list">${details}${logDetailRow('下载地址', release.url)}</dl></details>` : ''}
      ${conflict ? `<label class="hub-confirm"><input type="checkbox" id="hubReplace">当前使用其他配置，确认切换到 ${store.snapshot.gateway.development ? 'Rockfox Camp Dev' : 'Rockfox Camp'}</label>` : ''}
      ${action === 'restart' && launch ? '<label class="hub-confirm"><input type="checkbox" id="hubRestart">应用正在运行，我已保存工作并同意重启</label>' : ''}
      ${codex || item.id === 'claude-code' || (item.id === 'claude' && !mappedSingle) ? clientModelList(choices) : ''}
      <details class="hub-advanced" ${advanced ? 'open' : ''}><summary>高级配置</summary>
        ${mappedSingle && choices.length > 1
          ? clientModelPicker('hubModel', '映射到的真实模型', choices, model, { required: true })
          : item.id === 'claude-code' && choices.length > 1
            ? clientModelPicker('hubModel', '默认模型', choices, model, { required: true })
            : !codex && item.id !== 'claude' && item.id !== 'claude-code'
              ? clientModelPicker('hubModel', '模型范围', choices.filter(Boolean), model,
                { emptyLabel: choices.includes(null) ? all : '' }) : ''}
        ${action ? `<label class="hub-confirm"><input type="checkbox" id="hubLaunch" ${launch ? 'checked' : ''}>配置完成后${next}</label>` : ''}
        ${files.map(file => `<p class="field-note">${esc(file.path)}</p>${codeBlock(file.diff)}`).join('')}
      </details>`;
      show(item.added && !release ? `配置 ${item.name}` : '确认接入', body, previous() + command('connect', primaryLabel));
      const update = () => {
        elements.drawerFooter.querySelector('[data-action="hub-connect"]').disabled =
          Boolean(elements.drawerBody.querySelector('#hubRestart:not(:checked), #hubReplace:not(:checked)'));
      };
      update();
      elements.drawerBody.onchange = event => {
        const { id, value, checked } = event.target;
        if (id === 'hubRoute') return preview(targets[Number(value)], advanced, launchPreference);
        if (id === 'hubModel') return preview({ provider, account, model: value || null }, true, launchPreference);
        if (id === 'hubLaunch') return preview({ provider, account, model: codex ? target.model : model }, true, checked);
        update();
      };
    } catch (error) {
      if (!current(seq)) return;
      recovery(error, item);
    }
  }

  async function finish(result) {
    if (result.mode === 'upgrade') {
      const restarted = result.outcome === 'restarted';
      const failed = result.outcome === 'launch_failed';
      search = null;
      show(failed ? '升级已完成，重启未成功' : '客户端升级完成', `
        <dl class="key-value-list">
          ${result.previousVersion ? logDetailRow('原版本', result.previousVersion) : ''}
          ${logDetailRow('当前版本', result.version || selected?.installation?.version || '')}
          ${logDetailRow('配置', '保留原有网关配置与成员关系')}
          ${logDetailRow('运行状态', failed ? errorMessage({ code: result.code || 'CLIENT_OPEN_FAILED' })
            : restarted ? '已重新启动应用' : '已就绪')}
        </dl>`,
      '<button class="button" data-action="close-drawer">完成</button>');
      await loadState({ silent: true });
      return;
    }
    const messages = {
      started: '已配置并启动应用。', restarted: '已配置并重启应用。',
      terminal: '已配置并请求打开新终端，请在终端确认运行状态。', saved: '配置已保存。',
    };
    const failed = result.outcome === 'launch_failed';
    const needsRestart = result.code === 'CLIENT_RESTART_CONFIRMATION_REQUIRED';
    const message = needsRestart ? '应用已在安装时打开。请保存工作后，从客户端列表确认重启。'
      : result.code ? errorMessage({ code: result.code }) : failed ? errorMessage({ code: 'CLIENT_OPEN_FAILED' })
      : result.outcome === 'saved' ? (plan && !plan.action ? '配置已保存，未改变应用运行状态。' : '仅保存配置，未请求启动或重启。')
        : messages[result.outcome];
    const installed = plan?.release || result.connect;
    search = null;
    show(failed ? '已配置，启动失败' : '客户端配置完成', `
      <dl class="key-value-list">
        ${logDetailRow('安装', installed ? '已安装并复检' : '沿用已有应用')}
        ${logDetailRow('配置', '已加入我的客户端')}
        ${logDetailRow('启动', message)}
        ${logDetailRow('调用验证', '等待客户端发起新对话')}
      </dl><p class="callout">配置已保存。${needsRestart ? '重启后再发起新对话。' : '请在客户端中发送消息，再查看请求诊断。'}</p>`,
    (failed || result.code ? command('check-run', '重新检测运行状态', true, selected.id) : '')
      + command('diagnostics', '查看请求诊断', true) + '<button class="button" data-action="close-drawer">完成</button>');
    await loadState({ silent: true });
  }

  async function inspect(id, repair = false, initialTarget = null) {
    clearTimeout(timer);
    selected = store.snapshot.clientHub.members.find(member => member.id === id) || search?.entries.find(item => item.id === id);
    retryPreview = null;
    const seq = show('正在检测客户端', '<p role="status">正在检查安装位置与兼容性…</p>');
    try {
      const item = await probe(id);
      if (!current(seq)) return;
      selected = item;
      updateMember(item);
      if (isActive(item.job)) return follow(item.job);
      if (search && item.added && !repair && !initialTarget) {
          const client = clientEntries(store.snapshot).find(entry => entry.id === id);
        openClientDetails(client);
        elements.drawerFooter.insertAdjacentHTML('afterbegin', back);
        return;
      }
      if (item.automatic && item.installation.status === 'missing') {
        if (item.id !== 'vscode') return preview(initialTarget || {});
        const release = await post(`${path}/install/preview`, { client: id });
        if (!current(seq)) return;
        plan = { release };
        show('安装 VS Code', `<dl class="key-value-list">${logDetailRow('版本', release.version)}
          ${logDetailRow('发布方', item.publisher)}${logDetailRow('安装位置', release.target)}
          ${logDetailRow('官方下载', release.url)}</dl>
          <p class="callout">安装后将打开 VS Code 配置流程。原生密钥需在 VS Code 密码框填写，模型列表可一键自动写入。</p>`,
        previous() + command('install-editor', '一键安装并继续'));
        return;
      }
      if (item.installation.status === 'installed') {
        if (item.id !== 'vscode') return preview(initialTarget || {});
        return openConfiguration(item);
      }
      showInstall(item);
    } catch (error) {
      if (current(seq)) show('无法检测客户端', `<p role="alert">${esc(errorMessage(error))}</p>`,
        previous() + command('settings', '系统信息', true) + command('retry', '重试'));
    }
  }

  async function openConfiguration(item) {
    await configure(item.id);
    if (selected !== item || elements.drawerLayer.hidden) return;
    if (search) {
      elements.drawerLayer.querySelector('.hub-navigation')?.remove();
      elements.drawerBody.insertAdjacentHTML('beforebegin', `<div class="hub-navigation">${back}</div>`);
    }
  }

  async function follow(job, activeSeq = null) {
    if (!isActive(job)) {
      store.snapshot.clientHub.job = job;
      if (job.phase === 'completed' && job.outcome) return finish(job);
      if (job.phase === 'completed') return inspect(job.client);
      if (store.view === 'clients') renderCurrent();
      show(phases[job.phase], `<p role="status">${esc(job.phase === 'cancelled' ? '已取消，未写入配置。' : errorMessage({ code: job.code }))}</p>
        <a href="${esc(selected.url)}" target="_blank" rel="noopener noreferrer">官方安装指引 ↗</a>`,
        previous() + command('retry', '重新检测'));
      return;
    }
    const body = renderJobProgress(job, selected.name);
    const nonCancellable = ['installing', 'inspecting', 'configuring'].includes(job.phase);
    const footer = '<button class="button secondary" data-action="close-drawer">后台继续</button>'
      + (nonCancellable ? '' : command('cancel', '取消安装', true));
    let seq = activeSeq;
    if (seq && current(seq) && elements.drawerBody.querySelector('.hub-progress-card')) {
      elements.drawerTitle.textContent = phases[job.phase];
      elements.drawerBody.innerHTML = body;
      const hasCancel = Boolean(elements.drawerFooter.querySelector('[data-action="hub-cancel"]'));
      if (hasCancel === nonCancellable) elements.drawerFooter.innerHTML = footer;
    } else {
      seq = show(phases[job.phase], body, footer);
    }
    selected = { ...selected, job };
    store.snapshot.clientHub.job = job;
    updateMember(selected);
    timer = setTimeout(async function update() {
      if (!current(seq)) return;
      if (document.hidden) {
        timer = setTimeout(update, 2000);
        return;
      }
      try {
        const next = await api(`${path}/jobs/${job.id}`);
        if (current(seq)) await follow(next, seq);
      } catch (error) {
        if (current(seq)) show('无法读取安装进度', `<p role="alert">${esc(errorMessage(error))}</p>`, previous() + command('retry', '重新检测'));
      }
    }, 400);
  }

  async function act(button) {
    const action = button.dataset.action;
    if (action === 'hub-retry-catalog') return results();
    if (action === 'hub-check-run') {
      const originalText = button.textContent;
      button.disabled = true;
      button.textContent = '检测中…';
      const id = button.dataset.client || selected?.id;
      const seq = store.drawerSeq;
      try {
        const member = await probe(id);
        if (seq !== store.drawerSeq) return;
        updateMember(member);
        if (!elements.drawerLayer.hidden) closeDrawer();
        await loadState({ silent: true });
        showToast(installationLabel(member), member.installation.running == null
          ? errorMessage({ code: member.installation.code || 'CLIENT_RUNNING_UNKNOWN' })
          : member.installation.running ? '应用正在运行。' : '应用未运行，可在列表查看可用操作。');
      } catch (error) {
        showToast('检测未完成', errorMessage(error), true);
      } finally {
        button.disabled = false;
        button.textContent = originalText;
      }
      return;
    }
    if (action === 'hub-repair') return inspect(button.dataset.client, true);
    if (action === 'hub-reauth') {
      const retry = button.dataset.client ? null : retryPreview;
      const item = selected;
      const provider = button.dataset.provider || retry?.target.provider;
      const account = button.dataset.account || retry?.target.account;
      const id = button.dataset.client || item?.id;
      if (!provider || !account || !id) return;
      closeDrawer();
      return openProviderLoginDrawer(provider, account, () => {
        if (button.hasAttribute('data-model')) {
          selected = store.snapshot.clientHub.members.find(member => member.id === id) || item;
          if (selected) return preview({ provider, account, model: button.dataset.model || null }, true, false);
        }
        if (!retry) return inspect(id, true);
        selected = item;
        return preview(retry.target, retry.advanced, retry.launch);
      });
    }
    if (['hub-accounts', 'hub-diagnostics', 'hub-settings'].includes(action)) {
      const addAccount = button.closest('[data-add-account]')?.dataset.addAccount === 'true';
      closeDrawer();
      if (action === 'hub-settings') return navigate('settings');
      if (action === 'hub-diagnostics') {
        store.diagnosticOutcome = 'all';
        store.diagnosticProvider = 'all';
        store.diagnosticAction = 'all';
        store.diagnosticSearch = '';
      }
      navigate(action === 'hub-accounts' ? 'connections' : 'diagnostics');
      if (addAccount) document.querySelector('#addAccountProvider')?.focus();
      return;
    }
    if (action === 'hub-refresh-models') {
      const seq = ++store.drawerSeq;
      const retry = retryPreview;
      const provider = retry?.target.provider || 'unified';
      button.disabled = true;
      button.textContent = '正在刷新…';
      await ensureModels(provider, true, retry?.target.account || undefined);
      if (!current(seq)) return;
      if (retry) return preview(retry.target, retry.advanced, retry.launch);
      return inspect(selected.id);
    }
    if (action === 'hub-back') return catalog(true);
    if (action === 'hub-more') return results(true);
    if (action === 'hub-manual') {
      closeDrawer();
      const panel = document.querySelector('.client-api');
      panel.open = true;
      panel.scrollIntoView();
      return;
    }
    if (action === 'hub-select') {
      search.focus = button.dataset.client;
      search.scroll = elements.drawerBody.scrollTop;
      selected = search.entries.find(item => item.id === search.focus);
      return inspect(selected.id);
    }
    if (action === 'hub-retry') {
      if (retryPreview) return preview(retryPreview.target, retryPreview.advanced, retryPreview.launch);
      return inspect(selected?.id || search?.focus);
    }
    if (action === 'hub-configure') return openConfiguration(selected);
    const id = selected?.id || button.dataset.client;
    const seq = ++store.drawerSeq;
    button.disabled = true;
    try {
      if (action === 'hub-vscode-apply') {
        const selector = elements.drawerBody.querySelector('#configSupplier');
        const [provider, account] = JSON.parse(selector.value);
        const replace = elements.drawerBody.querySelector('#hubReplace');
        if (replace) replace.disabled = true;
        selector.disabled = true;
        button.textContent = '写入中…';
        const result = await post(`${path}/vscode/configure`, { provider, account, confirm: true,
          replace: Boolean(replace?.checked),
          revision: button.dataset.revision || undefined });
        store.snapshot.clientHub.members = result.members;
        if (current(seq)) closeDrawer();
        await loadState({ silent: true });
        showToast(`已自动写入 ${result.modelCount} 个模型`, `已更新 VS Code 的「${result.groupName}」组并保留备份。请在 VS Code 聊天中选择新模型验证。`);
      } else if (action === 'hub-verify' || action === 'hub-confirm-remove') {
        const verify = action === 'hub-verify';
        const selector = elements.drawerBody.querySelector('#configSupplier');
        const [provider, account] = verify ? JSON.parse(selector.value) : [];
        if (verify) selector.disabled = true;
        const hub = verify ? await post(`${path}/members`, { client: id, confirm: true, supplier: { provider, account } })
          : await api(`${path}/members/${encodeURIComponent(id)}?confirm=true`, { method: 'DELETE' });
        store.snapshot.clientHub.members = hub.members;
        if (current(seq)) closeDrawer();
        await loadState({ silent: true });
        if (verify) showToast('已检测到兼容模型', '在 VS Code 聊天中选择新模型，发一条消息验证连接。');
        else showToast('已从列表移除', '客户端配置未改变。');
      } else if (action === 'hub-install-editor') {
        const job = await post(`${path}/install`, { client: id, revision: plan.release.revision, confirm: true });
        if (current(seq)) return follow(job);
      } else if (action === 'hub-confirm-upgrade') {
        const restart = Boolean(elements.drawerBody.querySelector('#hubUpgradeRestart')?.checked);
        button.textContent = '升级中…';
        const job = await post(`${path}/upgrade`, {
          client: id, revision: plan.upgrade.revision, restart, confirm: true,
        });
        if (current(seq)) return follow(job);
      } else if (action === 'hub-connect') {
        const { planId } = plan;
        const restart = Boolean(elements.drawerBody.querySelector('#hubRestart')?.checked);
        const replace = Boolean(elements.drawerBody.querySelector('#hubReplace')?.checked);
        elements.drawerBody.onchange = null;
        elements.drawerBody.querySelectorAll('input, select').forEach(control => { control.disabled = true; });
        button.textContent = '接入中…';
        const result = await post(`${path}/connect`, {
          client: id, planId, confirm: true, restart, replace,
        });
        if (!current(seq)) return loadState({ silent: true });
        if (result.job) return follow(result.job);
        return finish(result);
      } else if (action === 'hub-cancel') {
        clearTimeout(timer);
        const job = await post(`${path}/jobs/${selected.job.id}/cancel`, {});
        if (current(seq)) await follow(job);
      }
    } catch (error) {
      if (!current(seq)) return;
      if (action === 'hub-verify' || action === 'hub-vscode-apply') {
        const selector = elements.drawerBody.querySelector('#configSupplier');
        selector.disabled = false;
        const replace = elements.drawerBody.querySelector('#hubReplace');
        if (replace) replace.disabled = false;
        if (action === 'hub-vscode-apply' && ['CONFIG_TARGET_CHANGED_SINCE_PREVIEW', 'CONFIG_FILE_CHANGED_SINCE_PREVIEW',
          'CLIENT_REPLACE_CONFIRMATION_REQUIRED'].includes(error.code)) {
          showToast('配置已变化，请重新确认', errorMessage(error), true);
          selector.dispatchEvent(new Event('change'));
          return;
        }
        button.disabled = false;
        button.textContent = action === 'hub-vscode-apply' ? '重试一键写入' : '重新检测';
        const feedback = elements.drawerBody.querySelector('#vscodeFeedback');
        feedback.innerHTML = `<strong>${action === 'hub-vscode-apply' ? '暂未找到可自动写入的 VS Code 模型组' : 'VS Code 配置尚未就绪'}</strong>
          <p>${esc(errorMessage(error))}</p>`;
        feedback.scrollIntoView({ block: 'nearest' });
        return;
      }
      if (action === 'hub-connect' || action === 'hub-install-editor') {
        if (action === 'hub-connect' && plan) {
          const { provider, account, model } = plan;
          retryPreview = { target: { provider, account, model }, advanced: true,
            launch: retryPreview?.launch };
        }
        return recovery(error, selected);
      }
      show('操作未完成', `<p role="alert">${esc(errorMessage(error))}</p>`, previous() + command('retry', '重新检测'));
    }
  }
  return {
    catalog, inspect, act, stop,
    async showJob(jobId) {
      const seq = show('正在读取接入任务', '<p role="status">正在核对任务进度…</p>', cancel);
      try {
        const job = await api(`${path}/jobs/${jobId}`);
        if (!current(seq)) return;
        const item = await probe(job.client);
        if (!current(seq)) return;
        if (item.job?.id !== jobId) throw new Error('任务已更新，请查看最新接入进度。');
        selected = item;
        return follow(item.job);
      } catch (error) {
        if (current(seq)) show('无法读取接入任务', `<p role="alert">${esc(errorMessage(error))}</p>`, cancel);
      }
    },
    reconnect() {
      if (search && elements.drawerBody.querySelector('#clientResults')) return results();
    },
    remove(id) {
      selected = store.snapshot.clientHub.members.find(item => item.id === id);
      show('从我的客户端移除？', '<p>只移除列表条目。不会卸载应用、停止进程、删除配置或备份，也不会撤销授权或停止已有同步。</p>',
        cancel + command('confirm-remove', '确认移除'));
    },
    async checkUpdates(button) {
      if (!store.snapshot?.clientHub?.members?.length) return;
      const original = button?.innerHTML;
      if (button) {
        button.disabled = true;
        button.textContent = '检查更新中…';
      }
      try {
        const { results } = await post(`${path}/updates/check`, { force: true });
        await loadState({ silent: true });
        const list = Object.values(results || {}).filter(Boolean);
        const updatable = list.filter(item => item.updateAvailable);
        const failed = list.filter(item => item.error);
        if (updatable.length) {
          showToast(`发现 ${updatable.length} 个客户端有新版本`, '可在对应客户端的「更多」菜单中一键升级。');
        } else if (failed.length) {
          showToast('部分客户端更新检查失败', '请检查网络连接后重试。', true);
        } else {
          showToast('所有客户端均为最新版本', '当前已安装的客户端无需升级。');
        }
      } catch (error) {
        showToast('检查更新失败', errorMessage(error), true);
      } finally {
        if (button) {
          button.disabled = false;
          button.innerHTML = original;
        }
      }
    },
    async upgrade(id) {
      clearTimeout(timer);
      selected = store.snapshot.clientHub.members.find(item => item.id === id);
      if (!selected) return;
      const seq = show(`升级 ${selected.name}`, '<p role="status">正在核对官方最新版本与安装条件…</p>', cancel);
      try {
        const release = await post(`${path}/upgrade/preview`, { client: id });
        if (!current(seq)) return;
        plan = { upgrade: release };
        const body = `
          <div class="callout">${icon('info')}<span>升级会从 ${esc(selected.publisher)} 官方渠道下载并校验签名/摘要，完成后保留原有 Rockfox 网关配置。</span></div>
          <dl class="key-value-list" style="margin-top:14px">
            ${logDetailRow('当前版本', release.currentVersion)}
            ${logDetailRow('最新版本', release.version)}
            ${logDetailRow('安装位置', release.target)}
            ${logDetailRow('下载来源', new URL(release.url).hostname)}
          </dl>
          ${release.requiresQuit ? '<label class="hub-confirm" style="margin-top:14px"><input type="checkbox" id="hubUpgradeRestart">应用正在运行，我已保存工作并同意关闭应用进行升级后重启</label>' : ''}`;
        show(`一键升级 ${selected.name}`, body, cancel + command('confirm-upgrade', '一键升级'));
        const updateBtn = () => {
          const btn = elements.drawerFooter.querySelector('[data-action="hub-confirm-upgrade"]');
          if (btn) btn.disabled = Boolean(elements.drawerBody.querySelector('#hubUpgradeRestart:not(:checked)'));
        };
        updateBtn();
        elements.drawerBody.onchange = updateBtn;
      } catch (error) {
        if (!current(seq)) return;
        if (error.code === 'CLIENT_MANUAL_INSTALL_REQUIRED') {
          show(`更新 ${selected.name}`, `<p class="callout">该平台暂不支持自动原地升级，请前往官方下载页面更新最新版本，完成后点击「重新检测」。</p>
            <p><a href="${esc(selected.url)}" target="_blank" rel="noopener noreferrer">前往 ${esc(selected.publisher)} 官方下载页面 ↗</a></p>`, cancel);
          return;
        }
        show('无法升级客户端', `<p role="alert">${esc(errorMessage(error))}</p>`, cancel);
      }
    },
    async run(button) {
      const id = button.dataset.client;
      const runType = button.dataset.run;
      const originalText = button.textContent;
      const session = store.snapshot.antigravity.find(item => `antigravity-${item.client}` === id);
      button.disabled = true;
      button.textContent = { open: '打开中…', start: '启动中…', session: '打开终端…' }[runType] || '处理中…';
      try {
        const result = await post(`${path}/run`, { client: id, action: runType, target: session?.saved, confirm: true });
        showToast({ opened: '已打开应用', started: '已启动应用', terminal: '已请求新建终端会话' }[result.outcome],
          '未修改配置或重启已有进程。');
      } catch (error) {
        showToast('未能打开客户端', errorMessage(error), true);
      } finally {
        button.disabled = false;
        button.textContent = originalText;
        const signal = probeController.signal;
        const settle = async () => {
          for (const wait of runType === 'start' ? [800, 1500, 2500] : [0]) {
            if (signal.aborted) return;
            if (wait) await new Promise(resolve => setTimeout(resolve, wait));
            if (signal.aborted) return;
            const item = await probe(id, signal);
            if (item && store.snapshot.clientHub.members.some(member => member.id === id)) updateMember(item);
            if (item?.installation?.capabilities?.open !== 'CLIENT_WINDOW_UNAVAILABLE') return;
          }
        };
        void settle().catch(error => {
          if (!signal.aborted) showToast('检测失败', errorMessage(error), true);
        });
      }
    },
    get fromCatalog() { return Boolean(search && selected); },
    async refresh(button) {
      if (!store.snapshot?.clientHub) return;
      if (refreshing) { refreshPending = button || refreshPending || true; return; }
      refreshing = true;
      const signal = probeController.signal;
      if (button) button.disabled = true;
      try {
        const hub = store.snapshot.clientHub;
        if (!hub.members.length) return;
        for (const member of hub.members) {
          const { id, installation } = member;
          if (store.view !== 'clients') break;
          if (!button && Date.now() - Date.parse(installation.checkedAt) < 25000) continue;
          const item = await probe(id, signal);
          Object.assign(member, item);
        }
        if (store.view !== 'clients' || store.snapshot.clientHub !== hub) return;
        const insights = await api(`${path}/insights`, { signal });
        hub.historyWindow = insights.historyWindow;
        hub.unattributed = insights.unattributed;
        for (const result of insights.results) {
          const member = hub.members.find(item => item.id === result.id);
          if (member) Object.assign(member, result, { lastCall: result.health.lastCall });
        }
        void post(`${path}/updates/check`, { force: false }, { signal }).then(({ results }) => {
          if (store.snapshot?.clientHub !== hub || !results) return;
          for (const member of hub.members) {
            if (Object.hasOwn(results, member.id)) member.update = results[member.id];
          }
          if (store.view === 'clients') renderCurrent();
        }).catch(() => {});
      } catch (error) {
        if (!signal.aborted) showToast('检测失败', errorMessage(error), true);
      } finally {
        refreshing = false;
        if (button) button.disabled = false;
        if (!signal.aborted && store.view === 'clients') refreshClientRows();
        if (refreshPending) {
          const pending = refreshPending;
          refreshPending = false;
          if (!signal.aborted && store.view === 'clients') void this.refresh(pending === true ? undefined : pending);
        }
      }
    },
  };
}
