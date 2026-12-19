import { codeBlock, emptyState, errorMessage, esc, icon, logDetailRow } from './format.js';

const kinds = { desktop: '桌面应用', cli: 'CLI', ide: 'IDE / 扩展' };
const statuses = {
  installed: '已安装', missing: '未安装', incompatible: '版本不兼容', unknown: '未检测',
  unsupported: '当前平台不支持', error: '检测失败',
};
const phases = {
  pending: '准备安装', downloading: '下载中', verifying: '验证文件和签名', installing: '安装中',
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

export function createHubUI({ store, elements, api, post, openDrawer, closeDrawer, renderCurrent, configure, showToast, loadState }) {
  const path = '/admin/api/clients';
  let search;
  let selected;
  let timer;
  let plan;
  let request = 0;
  let refreshing = false;
  const current = seq => store.drawerSeq === seq && !elements.drawerLayer.hidden;
  const back = '<button class="button secondary" data-action="hub-back">返回目录</button>';
  const cancel = '<button class="button secondary" data-action="close-drawer">取消</button>';
  const previous = () => search ? back : cancel;
  const command = (action, label, secondary = false) =>
    `<button class="button${secondary ? ' secondary' : ''}" data-action="hub-${action}">${label}</button>`;

  function stop() {
    clearTimeout(timer);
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
      if (seq === request) box.textContent = errorMessage(error);
    }
  }

  function renderResults(box) {
    box.innerHTML = search.entries.map(item => {
      const logo = item.id.startsWith('antigravity-') ? 'antigravity' : item.id;
      const status = !item.supported ? statuses.unsupported : item.added ? '已添加'
        : item.installation.status !== 'unknown' ? installationLabel(item) : item.automatic ? '可自动安装' : '官方指引';
      return `<button class="hub-option" data-action="hub-select" data-client="${esc(item.id)}" ${item.supported || item.added ? '' : 'disabled'}>
        <span class="client-logo">${icon(`client-${esc(logo)}`)}</span>
        <span><strong>${esc(item.name)}</strong><small>${esc(item.publisher)} · ${esc(kinds[item.kind])}</small></span>
        <small>${esc(status)}</small>${icon('chevron')}</button>`;
    }).join('') || emptyState('未找到匹配的客户端', '可尝试其他名称，或使用通用 API 接入。', command('manual', '通用 API 接入', true), true);
    if (search.next) box.insertAdjacentHTML('beforeend', command('more', '加载更多', true));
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
    if (index !== -1) members[index] = item;
    else if (item.added) members.push(item);
    if (store.view === 'clients') renderCurrent();
  }

  function showInstall(item) {
    const reason = item.installation.code || (item.job?.phase === 'failed' && item.job.code);
    show(installationLabel(item), `
      <p class="callout">${esc(reason ? errorMessage({ code: reason }) : '安装后重新检测，即可继续原来的配置流程。')}</p>
      <p><a href="${esc(item.url)}" target="_blank" rel="noopener noreferrer">前往 ${esc(item.publisher)} 官方安装页面 ↗</a></p>
      ${item.id === 'vscode' ? '<p>请在 VS Code 中确认 GitHub Copilot 扩展已安装并启用。</p>' : ''}
      ${['missing', 'unknown'].includes(item.installation.status) ? command('configure', '手动配置', true) : ''}`,
    previous() + command('retry', '重新检测'));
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
      const all = item.id === 'claude' ? '全部兼容的 Claude 模型' : `全部 ${choices.length - 1} 个兼容的 Gemini 模型`;
      const details = release ? `${logDetailRow('安装版本', `${item.publisher} · ${release.version}`)}
        ${logDetailRow('安装位置', release.target)}${logDetailRow('下载来源', new URL(release.url).hostname)}` : '';
      const next = running ? '重启应用' : item.kind === 'cli' ? '新建终端会话' : '启动应用';
      const body = `<dl class="key-value-list">
        ${logDetailRow('安装状态', release ? '将自动下载并安装' : installationLabel(item))}
        ${details}${logDetailRow('路由目标', route?.label || [provider, account].filter(Boolean).join(' / '))}
        ${logDetailRow('模型', model || all)}
        ${logDetailRow('配置完成后', launch ? next : '仅保存配置')}
      </dl>
      <p class="callout">${release ? '核对安装包摘要和发布者签名后安装。' : ''}${plan.unchanged
        ? '沿用已有配置，不重复写入。' : '自动备份已有配置，写入成功后加入「我的客户端」。'}</p>
      ${conflict ? '<label class="hub-confirm"><input type="checkbox" id="hubReplace">当前使用其他配置，确认切换到 Rockfox</label>' : ''}
      ${running && launch ? '<label class="hub-confirm"><input type="checkbox" id="hubRestart">应用正在运行，我已保存工作并同意重启</label>' : ''}
      <details class="hub-advanced" ${advanced ? 'open' : ''}><summary>高级配置</summary>
        <label class="field"><span class="field-label">路由目标</span><select id="hubRoute">
          ${route ? '' : '<option selected disabled>原路由</option>'}
          ${targets.map((t, i) => `<option value="${i}" ${t === route ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}
        </select></label>
        ${item.id !== 'claude' ? `<label class="field"><span class="field-label">模型</span><select id="hubModel">
          ${choices.map(id => `<option value="${esc(id || '')}" ${id === model ? 'selected' : ''}>${esc(id || all)}</option>`).join('')}
        </select></label>` : ''}
        <label class="hub-confirm"><input type="checkbox" id="hubLaunch" ${launch ? 'checked' : ''}>配置完成后${next}</label>
        ${release ? `<dl class="key-value-list">${logDetailRow('下载地址', release.url)}</dl>` : ''}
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
      show('暂时无法自动接入', `<p role="alert">${esc(errorMessage(error))}</p>
        ${item.installation.status === 'missing' ? `<p><a href="${esc(item.url)}" target="_blank" rel="noopener noreferrer">官方安装指引 ↗</a></p>` : ''}
        ${command('configure', '高级配置', true)}`, previous() + command('retry', '重新检测'));
    }
  }

  async function finish(result) {
    const messages = {
      started: '已配置并启动应用。', restarted: '已配置并重启应用。',
      terminal: '已配置并请求打开新终端，请在终端确认运行状态。', saved: '配置已保存。',
    };
    closeDrawer();
    if (result.outcome === 'launch_failed') {
      showToast('已配置，启动失败', result.code ? errorMessage({ code: result.code }) : '请手动启动客户端。', true);
    } else showToast('已加入我的客户端', messages[result.outcome]);
    await loadState({ silent: true });
  }

  async function inspect(id) {
    clearTimeout(timer);
    const seq = show('正在检测客户端', '<p role="status">正在检查安装位置与兼容性…</p>');
    try {
      const item = await post(`${path}/inspect`, { client: id });
      if (!current(seq)) return;
      selected = item;
      updateMember(item);
      if (isActive(item.job)) return follow(item.job);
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
        if (!item.added && item.id !== 'vscode') return preview();
        return openConfiguration(item);
      }
      showInstall(item);
    } catch (error) {
      if (current(seq)) show('无法检测客户端', `<p role="alert">${esc(errorMessage(error))}</p>`);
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
    if (action === 'hub-retry') return inspect(selected.id);
    if (action === 'hub-configure') return openConfiguration(selected);
    if (action === 'hub-remove') {
      selected = store.snapshot.clientHub.members.find(item => item.id === button.dataset.client);
      show('从我的客户端移除？', '<p>只移除列表条目。不会卸载应用、停止进程、删除配置或备份，也不会撤销授权或停止已有同步。</p>',
        cancel + command('confirm-remove', '确认移除'));
      return;
    }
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
      if (current(seq)) show('操作未完成', `<p role="alert">${esc(errorMessage(error))}</p>`, previous());
    }
  }
  return {
    catalog, inspect, act, stop,
    get fromCatalog() { return Boolean(search && selected); },
    async refresh(button) {
      if (refreshing || !store.snapshot?.clientHub) return;
      refreshing = true;
      if (button) button.disabled = true;
      try {
        for (const { id, installation } of store.snapshot.clientHub.members) {
          if (store.view !== 'clients') break;
          if (!button && installation.checkedAt) continue;
          const item = await post(`${path}/inspect`, { client: id });
          const index = store.snapshot.clientHub.members.findIndex(member => member.id === id);
          if (index !== -1) store.snapshot.clientHub.members[index] = item;
        }
      } catch (error) {
        showToast('检测失败', errorMessage(error), true);
      } finally {
        refreshing = false;
        if (button) button.disabled = false;
        if (store.view === 'clients' && elements.drawerLayer.hidden && !document.querySelector('.client-api[open]')) renderCurrent();
      }
    },
  };
}
