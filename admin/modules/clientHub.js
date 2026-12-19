import { codeBlock, emptyState, errorMessage, esc, icon, logDetailRow } from './format.js';
import { clientEntries, clientModelPicker } from './clients.js';

const kinds = { desktop: '桌面应用', cli: 'CLI', ide: 'IDE / 扩展' };
const statuses = {
  installed: '已安装', missing: '未安装', incompatible: '版本不兼容', unknown: '未检测',
  unsupported: '当前平台不支持', error: '检测失败',
};
const phases = {
  pending: '准备安装', downloading: '下载中', verifying: '验证安装包', installing: '安装中',
  inspecting: '安装后复检', configuring: '正在配置网关并应用启动选项', completed: '已完成', failed: '接入未完成', cancelled: '安装已取消',
};

function isActive(job) {
  return job && !['completed', 'failed', 'cancelled'].includes(job.phase);
}

export function installationLabel(member) {
  const { status, version } = member.installation;
  if (isActive(member.job) || (member.job && status !== 'installed' && member.job.phase !== 'completed')) {
    return phases[member.job.phase];
  }
  return [statuses[status], version].filter(Boolean).join(' · ');
}

export function pendingConnection(hub) {
  const job = hub.job;
  if (!job || hub.members.some(item => item.id === job.client) || job.phase === 'cancelled') return '';
  const name = { codex: 'ChatGPT / Codex', claude: 'Claude Desktop', vscode: 'VS Code',
    'antigravity-app': 'Google Antigravity App', 'antigravity-cli': 'Google Antigravity CLI' }[job.client];
  return `<div class="hub-inline callout"><span>${esc(name)} · ${esc(phases[job.phase])}</span>
    <button class="button small secondary" data-action="hub-resume" data-client="${esc(job.client)}">${isActive(job) ? '查看进度' : '继续接入'}</button></div>`;
}

export function createHubUI({ store, elements, api, post, openDrawer, closeDrawer, renderCurrent, configure,
  showToast, loadState, navigate, ensureModels, openClientDetails, openProviderLoginDrawer, refreshClientRows }) {
  const path = '/admin/api/clients';
  let search;
  let selected;
  let timer;
  let plan;
  let observer;
  let retryPreview;
  let request = 0;
  let refreshing = false;
  let refreshPending = false;
  const current = seq => store.drawerSeq === seq && !elements.drawerLayer.hidden;
  const back = '<button class="button secondary" data-action="hub-back">返回目录</button>';
  const cancel = '<button class="button secondary" data-action="close-drawer">取消</button>';
  const previous = () => search ? back : cancel;
  const command = (action, label, secondary = false) =>
    `<button class="button${secondary ? ' secondary' : ''}" data-action="hub-${action}">${label}</button>`;

  function stop() {
    clearTimeout(timer);
    observer?.disconnect();
    retryPreview = null;
    elements.drawerLayer.querySelector('.hub-navigation')?.remove();
    request++;
    search = selected = plan = null;
  }

  function show(title, body, footer = previous()) {
    observer?.disconnect();
    const seq = ++store.drawerSeq;
    openDrawer({ title, eyebrow: selected?.name || '客户端接入', body, footer });
    elements.drawerBody.scrollTop = 0;
    return seq;
  }

  async function results(append = false) {
    observer?.disconnect();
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
      if (seq === request) box.textContent = errorMessage(error);
    }
  }

  function optionState(item) {
    const inspection = !item.supported ? statuses.unsupported : installationLabel(item);
    const ability = item.automatic ? '支持自动安装' : '手动安装';
    return `${esc(inspection)}<small>${item.added ? '已添加'
      : item.installation.status === 'installed' ? (item.id === 'vscode' ? '配置指引' : '可配置') : ability}</small>`;
  }

  function renderResults(box) {
    box.innerHTML = search.entries.map(item => {
      const logo = item.id.startsWith('antigravity-') ? 'antigravity' : item.id;
      return `<button class="hub-option" data-action="hub-select" data-client="${esc(item.id)}" ${item.supported || item.added ? '' : 'disabled'}>
        <span class="client-logo">${icon(`client-${esc(logo)}`)}</span>
        <span><strong>${esc(item.name)}</strong><small>${esc(item.publisher)} · ${esc(kinds[item.kind])}</small></span>
        <span class="hub-option-state">${optionState(item)}</span>${icon('chevron')}</button>`;
    }).join('') || emptyState('未找到匹配的客户端', '可尝试其他名称，或使用通用 API 接入。', command('manual', '通用 API 接入', true), true);
    if (search.next) box.insertAdjacentHTML('beforeend', command('more', '加载更多', true));
    // Probe only visible rows, without moving focus or reordering while the user types.
    observer?.disconnect();
    const queue = [];
    let busy = 0;
    const visible = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) queue.push(entry.target);
        else if (queue.includes(entry.target)) queue.splice(queue.indexOf(entry.target), 1);
      }
      pump();
    }, { root: elements.drawerBody });
    function pump() {
      while (visible === observer && box.isConnected && queue.length && busy < 2) {
        const row = queue.shift();
        visible.unobserve(row);
        busy++;
        post(`${path}/inspect`, { client: row.dataset.client }).then(item => {
          if (visible !== observer || !row.isConnected) return;
          search.entries = search.entries.map(entry => entry.id === item.id ? item : entry);
          row.querySelector('.hub-option-state').innerHTML = optionState(item);
        }).catch(error => {
          if (row.isConnected) row.querySelector('.hub-option-state').textContent = errorMessage(error);
        }).finally(() => { busy--; pump(); });
      }
    }
    observer = visible;
    for (const row of box.querySelectorAll('.hub-option:enabled')) {
      const item = search.entries.find(entry => entry.id === row.dataset.client);
      if (item.supported && !item.installation.checkedAt) visible.observe(row);
    }
  }

  function catalog(restore = false) {
    clearTimeout(timer);
    elements.drawerLayer.querySelector('.hub-navigation')?.remove();
    selected = null;
    if (!restore) search = { q: '', kind: '', all: false };
    const seq = show('添加客户端', `<div class="hub-filters">
      <label class="search-box">${icon('search')}<input id="clientSearch" type="search" maxlength="128" aria-label="搜索客户端" placeholder="搜索名称、发布方或命令，如 agy" value="${esc(search.q)}"></label>
      <select id="clientKind" aria-label="客户端类型"><option value="">全部类型</option>${Object.entries(kinds).map(([id, text]) =>
        `<option value="${id}" ${id === search.kind ? 'selected' : ''}>${text}</option>`).join('')}</select>
      <label><input type="checkbox" id="clientAllPlatforms" ${search.all ? 'checked' : ''}> 所有平台</label>
      </div><div id="clientResults" aria-live="polite"></div>`, cancel);
    const body = elements.drawerBody;
    const field = body.querySelector('#clientSearch');
    field.oninput = () => { search.q = field.value; results(); };
    body.querySelector('#clientKind').onchange = event => { search.kind = event.target.value; results(); };
    body.querySelector('#clientAllPlatforms').onchange = event => { search.all = event.target.checked; results(); };
    body.onkeydown = event => {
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
    requestAnimationFrame(() => {
      if (!current(seq)) return;
      const focused = restore && [...body.querySelectorAll('.hub-option')].find(item => item.dataset.client === search.focus);
      (focused || field).focus({ preventScroll: true });
      if (restore) body.scrollTop = search.scroll;
    });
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
    const blocked = ['ANTIGRAVITY_GATEWAY_CONFLICT', 'ANTIGRAVITY_MANAGED_SETTINGS_UNREADABLE'].includes(reason);
    show(installationLabel(item), `
      <p class="callout">${esc(reason ? errorMessage({ code: reason }) : item.installation.status === 'incompatible'
        ? '请从官方渠道更新客户端，退出旧版本后重新检测。' : '安装后重新检测，即可继续原来的配置流程。')}</p>
      ${blocked ? '<p>请联系管理员核对 admin_settings.json 和 AGY_LLM_GATEWAY_* 环境设置。不会覆盖已有策略。</p>' : ''}
      ${blocked ? '' : `<p><a href="${esc(item.url)}" target="_blank" rel="noopener noreferrer">前往 ${esc(item.publisher)} 官方${item.installation.status === 'incompatible' ? '更新' : '安装'}页面 ↗</a></p>`}
      ${item.id === 'vscode' ? '<p>请在 VS Code 中确认 GitHub Copilot 扩展已安装并启用。</p>' : ''}
      ${['missing', 'unknown'].includes(item.installation.status) ? command('configure', '手动配置', true) : ''}`,
    previous() + command('retry', '重新检测'));
  }

  function recovery(error, item) {
    const code = error.code || '';
    const model = {
      LIVE_CLAUDE_MESSAGES_MODEL_REQUIRED: 'Claude',
      LIVE_RESPONSES_MODEL_REQUIRED: 'Responses',
      ANTIGRAVITY_GEMINI_MODEL_REQUIRED: 'Gemini',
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
    show(title, `${installed ? `<p>${icon('check')} ${esc(item.name)} 已安装</p>` : ''}
      <p role="alert">${esc(text)}</p><div class="hub-inline" data-add-account="${Boolean(model)}">${actions}</div>
      ${technical ? `<details class="hub-advanced"><summary>技术详情</summary><p>${esc(errorMessage(error))}</p></details>` : ''}
      ${item?.installation.status === 'missing' ? `<p><a href="${esc(item.url)}" target="_blank" rel="noopener noreferrer">官方安装指引 ↗</a></p>` : ''}`,
    previous() + command('configure', '高级配置', true));
  }

  function routes() {
    const targets = [{ provider: 'unified', account: null, label: '统一 Gateway' }];
    for (const provider of store.snapshot.providers.filter(p => p.supported && p.id !== 'github')) {
      for (const entry of provider.accounts || []) {
        const account = entry.login || entry.id;
        targets.push({ provider: provider.id, account, label: `${provider.name} · ${account}` });
      }
    }
    return targets;
  }

  async function preview(target = {}, advanced = false, launch = true) {
    const item = selected;
    const existing = clientEntries(store.snapshot).find(row => row.id === item.id);
    if (!target.provider && existing?.provider) {
      target = { provider: existing.provider, account: existing.providerAccount,
        model: existing.sessionClient ? store.snapshot.antigravity.find(row => row.client === existing.sessionClient)?.saved?.model : existing.model };
    }
    retryPreview = { target, advanced, launch };
    const seq = show('正在准备接入', '<p role="status">正在核对安装条件、当前配置和可用模型…</p>');
    plan = null;
    const targets = routes();
    try {
      const summary = await post(`${path}/connect/preview`, {
        client: item.id, provider: target.provider, account: target.account, model: target.model, launch,
      });
      if (!current(seq)) return;
      plan = summary;
      const { release, provider, account, model, choices, files, conflict, running } = plan;
      const route = targets.find(t => t.provider === provider && t.account === account);
      if (plan.selectModel) {
        show('选择 Gemini 模型', `<p class="callout">当前路由有 ${choices.length} 个兼容模型，超过一次可提供的 32 个。请选择一个模型后继续接入。</p>
          ${clientModelPicker('hubModel', 'Gemini 模型', choices, null, { required: true })}`,
        previous() + command('configure', '高级配置', true));
        elements.drawerBody.onchange = event => {
          if (event.target.id === 'hubModel' && event.target.value) {
            return preview({ provider, account, model: event.target.value }, true, launch);
          }
        };
        return;
      }
      const all = `全部 ${plan.modelCount} 个兼容的 ${item.id === 'claude' ? 'Claude' : 'Gemini'} 模型`;
      const details = release ? `${logDetailRow('安装版本', `${item.publisher} · ${release.version}`)}
        ${logDetailRow('安装位置', release.target)}${logDetailRow('下载来源', new URL(release.url).hostname)}` : '';
      const next = running ? '重启应用' : item.kind === 'cli' ? '新建终端会话' : '启动应用';
      const step = (symbol, title, description) => `<li>${icon(symbol)}<div><strong>${esc(title)}</strong><p>${esc(description)}</p></div></li>`;
      const body = `<ol class="hub-steps">
        ${step(release ? 'box' : 'check', release ? '自动下载安装' : '已安装',
          release ? `${item.publisher} · ${release.version} · ${release.platform === 'linux-x64' ? '校验固定摘要与架构' : '校验摘要与签名'}` : `${item.name} ${item.installation.version || ''}`)}
        ${step('sliders', plan.unchanged ? '沿用已有配置' : '自动备份并配置网关',
          `${route?.label || [provider, account].filter(Boolean).join(' / ')} · ${model || all}`)}
        ${step('bolt', launch ? next : '仅保存配置', launch
          ? (item.kind === 'cli' ? '不打断已有终端会话' : '完成后请在客户端发起一次对话') : '不启动或重启应用')}
      </ol>
      ${release ? `<details class="hub-advanced"><summary>安装详情 · ${esc(release.target)}</summary>
        <dl class="key-value-list">${details}${logDetailRow('下载地址', release.url)}</dl></details>` : ''}
      ${conflict ? '<label class="hub-confirm"><input type="checkbox" id="hubReplace">当前使用其他配置，确认切换到 Rockfox</label>' : ''}
      ${running && launch ? '<label class="hub-confirm"><input type="checkbox" id="hubRestart">应用正在运行，我已保存工作并同意重启</label>' : ''}
      <details class="hub-advanced" ${advanced ? 'open' : ''}><summary>高级配置</summary>
        <label class="field"><span class="field-label">路由目标</span><select id="hubRoute">
          ${route ? '' : '<option selected disabled>原路由</option>'}
          ${targets.map((t, i) => `<option value="${i}" ${t === route ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}
        </select></label>
        ${item.id !== 'claude' ? clientModelPicker('hubModel', '模型', choices.filter(Boolean), model,
          { emptyLabel: choices.includes(null) ? all : '' }) : ''}
        <label class="hub-confirm"><input type="checkbox" id="hubLaunch" ${launch ? 'checked' : ''}>配置完成后${next}</label>
        ${files.map(file => `<p class="field-note">${esc(file.path)}</p>${codeBlock(file.diff)}`).join('')}
      </details>`;
      show('确认接入', body, previous() + command('connect', '一键接入'));
      const update = () => {
        elements.drawerFooter.querySelector('[data-action="hub-connect"]').disabled =
          Boolean(elements.drawerBody.querySelector('#hubRestart:not(:checked), #hubReplace:not(:checked)'));
      };
      update();
      elements.drawerBody.onchange = event => {
        const { id, value, checked } = event.target;
        if (id === 'hubRoute') return preview(targets[Number(value)], true, launch);
        if (id === 'hubModel') return preview({ provider, account, model: value || null }, true, launch);
        if (id === 'hubLaunch') return preview({ provider, account, model }, true, checked);
        update();
      };
    } catch (error) {
      if (!current(seq)) return;
      recovery(error, item);
    }
  }

  async function finish(result) {
    const messages = {
      started: '已配置并启动应用。', restarted: '已配置并重启应用。',
      terminal: '已配置并请求打开新终端，请在终端确认运行状态。', saved: '配置已保存。',
    };
    const failed = result.outcome === 'launch_failed';
    const message = failed ? (result.code ? errorMessage({ code: result.code }) : '请手动启动客户端。') : messages[result.outcome];
    const installed = plan?.release || result.connect;
    search = null;
    show(failed ? '已配置，启动失败' : '客户端配置完成', `
      <dl class="key-value-list">
        ${logDetailRow('安装', installed ? '已安装并复检' : '沿用已有应用')}
        ${logDetailRow('配置', '已加入我的客户端')}
        ${logDetailRow('启动', message)}
        ${logDetailRow('调用验证', '等待客户端发起新对话')}
      </dl><p class="callout">配置已保存。请在客户端中发送消息，再查看请求诊断。</p>`,
    command('diagnostics', '查看请求诊断', true) + '<button class="button" data-action="close-drawer">完成</button>');
    await loadState({ silent: true });
  }

  async function inspect(id, repair = false) {
    clearTimeout(timer);
    selected = store.snapshot.clientHub.members.find(member => member.id === id) || search?.entries.find(item => item.id === id);
    retryPreview = null;
    const seq = show('正在检测客户端', '<p role="status">正在检查安装位置与兼容性…</p>');
    try {
      const item = await post(`${path}/inspect`, { client: id });
      if (!current(seq)) return;
      selected = item;
      updateMember(item);
      if (isActive(item.job)) return follow(item.job);
      if (search && item.added && !repair) {
        const client = clientEntries(store.snapshot).find(entry => entry.id === id);
        openClientDetails(client);
        elements.drawerFooter.insertAdjacentHTML('afterbegin', back);
        return;
      }
      if (item.automatic && item.installation.status === 'missing') {
        if (item.id !== 'vscode') return preview();
        const release = await post(`${path}/install/preview`, { client: id });
        if (!current(seq)) return;
        plan = { release };
        show('安装 VS Code', `<dl class="key-value-list">${logDetailRow('版本', release.version)}
          ${logDetailRow('发布方', item.publisher)}${logDetailRow('安装位置', release.target)}
          ${logDetailRow('官方下载', release.url)}</dl>
          <p class="callout">安装后将打开配置指引。Copilot 扩展和密钥需在 VS Code 内设置。</p>`,
        previous() + command('install-editor', '安装并继续'));
        return;
      }
      if (item.installation.status === 'installed') {
        if ((!item.added || repair) && item.id !== 'vscode') return preview();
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
    if (item.id === 'vscode' && !item.added) {
      elements.drawerFooter.querySelector('[data-action="close-drawer"]').outerHTML = command('verify', '完成并检测');
    }
  }

  async function follow(job) {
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
    const seq = show(phases[job.phase], `<p role="status">正在接入 ${esc(selected.name)} ${esc(job.version)}。关闭面板后任务仍会继续。</p>`,
      '<button class="button secondary" data-action="close-drawer">关闭</button>'
      + (['installing', 'inspecting', 'configuring'].includes(job.phase) ? '' : command('cancel', '取消安装', true)));
    selected = { ...selected, job };
    updateMember(selected);
    timer = setTimeout(async () => {
      if (!current(seq)) return;
      try {
        const next = await api(`${path}/jobs/${job.id}`);
        if (current(seq)) await follow(next);
      } catch (error) {
        if (current(seq)) show('无法读取安装进度', `<p role="alert">${esc(errorMessage(error))}</p>`, previous() + command('retry', '重新检测'));
      }
    }, 800);
  }

  async function act(button) {
    const action = button.dataset.action;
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
      if (action === 'hub-verify' || action === 'hub-confirm-remove') {
        const verify = action === 'hub-verify';
        const hub = verify ? await post(`${path}/members`, { client: id, confirm: true })
          : await api(`${path}/members/${encodeURIComponent(id)}?confirm=true`, { method: 'DELETE' });
        store.snapshot.clientHub.members = hub.members;
        if (current(seq)) closeDrawer();
        await loadState({ silent: true });
        showToast(verify ? '已检测到配置并加入列表' : '已从列表移除', '客户端配置未改变。');
      } else if (action === 'hub-install-editor') {
        const job = await post(`${path}/install`, { client: id, revision: plan.release.revision, confirm: true });
        if (current(seq)) return follow(job);
      } else if (action === 'hub-connect') {
        const { provider, account, model, revision } = plan;
        const launch = elements.drawerBody.querySelector('#hubLaunch').checked;
        const restart = Boolean(elements.drawerBody.querySelector('#hubRestart')?.checked);
        const replace = Boolean(elements.drawerBody.querySelector('#hubReplace')?.checked);
        elements.drawerBody.onchange = null;
        elements.drawerBody.querySelectorAll('input, select').forEach(control => { control.disabled = true; });
        button.textContent = '接入中…';
        const result = await post(`${path}/connect`, {
          client: id, provider, account, model, revision, confirm: true, launch, restart, replace,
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
      if (action === 'hub-verify') {
        show('VS Code 配置尚未就绪', `<p role="alert">${esc(errorMessage(error))}</p>
          <p>请在 VS Code 中核对模型 ID、完整地址和接口类型，再次检测不会修改配置。</p>`,
        previous() + command('configure', '配置指引', true) + command('verify', '重新检测'));
        return;
      }
      if (action === 'hub-connect' || action === 'hub-install-editor') {
        if (action === 'hub-connect' && plan) {
          const { provider, account, model } = plan;
          retryPreview = { target: { provider, account, model }, advanced: true, launch: elements.drawerBody.querySelector('#hubLaunch')?.checked !== false };
        }
        return recovery(error, selected);
      }
      show('操作未完成', `<p role="alert">${esc(errorMessage(error))}</p>`, previous() + command('retry', '重新检测'));
    }
  }
  return {
    catalog, inspect, act, stop,
    remove(id) {
      selected = store.snapshot.clientHub.members.find(item => item.id === id);
      show('从我的客户端移除？', '<p>只移除列表条目。不会卸载应用、停止进程、删除配置或备份，也不会撤销授权或停止已有同步。</p>',
        cancel + command('confirm-remove', '确认移除'));
    },
    async run(button) {
      const id = button.dataset.client;
      const session = store.snapshot.antigravity.find(item => `antigravity-${item.client}` === id);
      button.disabled = true;
      try {
        const result = await post(`${path}/run`, { client: id, action: button.dataset.run, target: session?.saved, confirm: true });
        showToast({ opened: '已打开应用', started: '已启动应用', terminal: '已请求新建终端会话' }[result.outcome],
          '未修改配置或重启已有进程。');
      } catch (error) {
        showToast('未能打开客户端', errorMessage(error), true);
      } finally {
        button.disabled = false;
        const item = await post(`${path}/inspect`, { client: id }).catch(error => {
          showToast('检测失败', errorMessage(error), true);
        });
        if (item && store.snapshot.clientHub.members.some(member => member.id === id)) updateMember(item);
      }
    },
    get fromCatalog() { return Boolean(search && selected); },
    async refresh(button) {
      if (!store.snapshot?.clientHub) return;
      if (refreshing) { refreshPending = button || refreshPending || true; return; }
      refreshing = true;
      if (button) button.disabled = true;
      try {
        const hub = store.snapshot.clientHub;
        if (!hub.members.length) return;
        for (const member of hub.members) {
          const { id, installation } = member;
          if (store.view !== 'clients') break;
          if (!button && Date.now() - Date.parse(installation.checkedAt) < 25000) continue;
          const item = await post(`${path}/inspect`, { client: id });
          Object.assign(member, item);
        }
        if (store.view !== 'clients' || store.snapshot.clientHub !== hub) return;
        const insights = await api(`${path}/insights`);
        hub.historyWindow = insights.historyWindow;
        hub.unattributed = insights.unattributed;
        for (const result of insights.results) {
          const member = hub.members.find(item => item.id === result.id);
          if (member) Object.assign(member, result, { lastCall: result.health.lastCall });
        }
      } catch (error) {
        showToast('检测失败', errorMessage(error), true);
      } finally {
        refreshing = false;
        if (button) button.disabled = false;
        if (store.view === 'clients') refreshClientRows();
        if (refreshPending) {
          const pending = refreshPending;
          refreshPending = false;
          if (store.view === 'clients') void this.refresh(pending === true ? undefined : pending);
        }
      }
    },
  };
}
