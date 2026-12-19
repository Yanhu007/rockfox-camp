import { emptyState, errorMessage, esc, icon, logDetailRow } from './format.js';

const kinds = { desktop: '桌面应用', cli: 'CLI', ide: 'IDE / 扩展' };
const statuses = {
  installed: '已安装', missing: '未安装', incompatible: '版本不兼容', unknown: '未检测',
  unsupported: '当前平台不支持', error: '检测失败',
};
const phases = {
  pending: '准备安装', downloading: '下载中', verifying: '验证文件和签名', installing: '安装中',
  inspecting: '安装后复检', completed: '安装完成', failed: '安装失败', cancelled: '安装已取消',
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

export function createHubUI({ store, elements, api, post, openDrawer, closeDrawer, renderCurrent, configure, showToast }) {
  const path = '/admin/api/clients';
  let search;
  let selected;
  let timer;
  let release;
  let request = 0;
  let refreshing = false;
  const current = seq => store.drawerSeq === seq && !elements.drawerLayer.hidden;
  const back = '<button class="button secondary" data-action="hub-back">返回目录</button>';
  const cancel = '<button class="button secondary" data-action="close-drawer">取消</button>';
  const previous = () => search ? back : cancel;
  const add = '<button class="button secondary" data-action="hub-add">添加到我的客户端</button>';
  const command = (action, label, secondary = false) =>
    `<button class="button${secondary ? ' secondary' : ''}" data-action="hub-${action}">${label}</button>`;

  function stop() {
    clearTimeout(timer);
    elements.drawerLayer.querySelector('.hub-navigation')?.remove();
    request++;
    search = selected = release = null;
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
    const index = members.findIndex(member => member.id === item.id);
    if (index !== -1) members[index] = item;
    else if (item.added) members.push(item);
    if (store.view === 'clients') renderCurrent();
  }

  function showInstall(item) {
    const automatic = item.automatic && item.installation.status === 'missing';
    const reason = item.installation.code || (item.job?.phase === 'failed' && item.job.code);
    show(installationLabel(item), `
      <p class="callout">${esc(reason ? errorMessage({ code: reason }) : '安装后重新检测，即可继续原来的配置流程。')}</p>
      <p><a href="${esc(item.url)}" target="_blank" rel="noopener noreferrer">前往 ${esc(item.publisher)} 官方安装页面 ↗</a></p>
      ${item.id === 'vscode' ? '<p>请在 VS Code 中确认 GitHub Copilot 扩展已安装并启用。</p>' : ''}
      <div class="hub-inline">${command('retry', '重新检测', true)}${item.added ? '' : add}</div>`,
    previous() + (automatic ? command('plan', '查看安装计划') : '')
      + (['unsupported', 'incompatible', 'error'].includes(item.installation.status) ? '' : command('configure', '仅配置', automatic)));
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
      if (item.installation.status === 'installed') return openConfiguration(item);
      showInstall(item);
    } catch (error) {
      if (current(seq)) show('无法检测客户端', `<p role="alert">${esc(errorMessage(error))}</p>`);
    }
  }

  async function openConfiguration(item) {
    await configure(item.id);
    if (!search || selected !== item || elements.drawerLayer.hidden) return;
    elements.drawerLayer.querySelector('.hub-navigation')?.remove();
    elements.drawerBody.insertAdjacentHTML('beforebegin',
      `<div class="hub-navigation">${back}${item.added ? '' : add}</div>`);
  }

  async function follow(job) {
    if (!isActive(job)) return inspect(selected.id);
    const seq = show(phases[job.phase], `<p role="status">正在安装 ${esc(selected.name)} ${esc(job.version)}。关闭面板后任务仍会继续。</p>`,
      '<button class="button secondary" data-action="close-drawer">关闭</button>'
      + (['installing', 'inspecting'].includes(job.phase) ? '' : command('cancel', '取消安装', true)));
    selected = { ...selected, added: true, job };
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
      if (action === 'hub-add' || action === 'hub-confirm-remove') {
        const addMember = action === 'hub-add';
        const hub = addMember ? await post(`${path}/members`, { client: id, confirm: true })
          : await api(`${path}/members/${encodeURIComponent(id)}?confirm=true`, { method: 'DELETE' });
        store.snapshot.clientHub = hub;
        if (current(seq)) closeDrawer();
        renderCurrent();
        showToast(addMember ? '已添加到我的客户端' : '已从列表移除', '客户端配置未改变。');
      } else if (action === 'hub-plan') {
        const plan = await post(`${path}/install/preview`, { client: id });
        if (!current(seq)) return;
        release = plan;
        show('确认下载安装', `<dl class="key-value-list">
          ${logDetailRow('发布方', selected.publisher)}${logDetailRow('版本', plan.version)}
          ${logDetailRow('平台', plan.platform)}${logDetailRow('官方下载', plan.url)}
          ${logDetailRow('安装位置', plan.target)}</dl>
          <p class="callout">仅安装到当前用户目录。校验 SHA-512 和 Google 签名，不覆盖现有文件。完成后继续配置，不会自动启动。</p>`,
        command('retry', '返回', true) + command('install', '下载安装并继续'));
      } else if (action === 'hub-install' || action === 'hub-cancel') {
        clearTimeout(timer);
        const job = action === 'hub-install'
          ? await post(`${path}/install`, { client: id, revision: release.revision, confirm: true })
          : await post(`${path}/jobs/${selected.job.id}/cancel`, {});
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
