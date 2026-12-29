const element = id => document.getElementById(id);
const request = (action, proof = null) => window.__TAURI__.core.invoke('settings_action', { action, proof });
const labels = {
  INSTALLED_APP_REQUIRED: '请在安装后的桌面应用中设置。',
  MENU_STARTUP_FAILED: '无法更改系统菜单的登录启动项。请检查系统权限后重试。',
  RUNTIME_NOT_CONFIGURED: '返回工作台并启动本机服务后，即可设置。',
  RUNTIME_DAMAGED: '服务副本校验失败，请在下方修复。',
  RUNTIME_UNAVAILABLE: '无法加载应用内置组件，请重新安装桌面应用。无需另外安装 Node.js。',
  RUNTIME_INCOMPATIBLE: '运行目录版本不兼容，请先核实原安装版本。',
  RUNTIME_DOWNGRADE: '本机服务版本较新，请先更新桌面应用。如需回退服务，请选择「预览回退」。',
  RUNTIME_NO_ROLLBACK: '没有可回退的兼容版本。',
  RUNTIME_PLAN_CHANGED: '计划已失效，请重新预览。',
  RUNTIME_REPAIR_REQUIRES_STOP: '请先停止本机服务，再修复副本。',
  RUNTIME_REPAIR_FAILED: '修复副本未通过检查。原文件未替换，请核对应用安装。',
  RUNTIME_ROLLED_BACK: '切换失败，已重新启动原版本。',
  RUNTIME_RECOVERY_REQUIRED: '未能确认恢复，请核对私有备份和运行目录，不要重复操作。',
  SERVER_BUSY: '仍有请求、授权、安装或同步在进行。请稍后再试。',
  SERVER_INSTANCE_CHANGED: '服务实例已变化，请重新检测。',
  STARTUP_UNVERIFIED: '无法确认现有启动项属于当前用户和服务，未修改。',
  STARTUP_INSPECTION_FAILED: '无法读取登录启动项，请检查系统权限。',
  STARTUP_CHANGE_FAILED: '无法核对登录启动项变更，请检查系统设置。',
  STARTUP_CHANGED: '登录启动项已发生变化，请重新检测后再试。',
};
const describe = code => labels[code] ?? '操作未完成，请重新检测并检查本机安装和权限。';
const actions = ['stop', 'repair', 'update', 'rollback'];
const portalNavItems = [...document.querySelectorAll('[data-portal-view]')];
let pending;
let info;
let settingsBusy = false;

async function openPortal(view = null) {
  if (settingsBusy || updateView?.phase === 'installing') return;
  document.body.classList.remove('sidebar-open');
  try {
    await window.__TAURI__.core.invoke('window_action', { action: 'open-portal', view });
  } catch {
    location.href = 'index.html';
  }
}

function lock(busy) {
  settingsBusy = busy;
  const installing = updateView?.phase === 'installing';
  const blocked = busy || Boolean(pending) || installing;
  for (const id of [...actions, 'refresh']) element(id).disabled = blocked;
  for (const id of ['menu', 'service']) element(id).disabled = blocked || element(id).dataset.available !== 'yes';
  for (const id of ['apply', 'cancel']) element(id).disabled = busy;
  element('back').hidden = busy || installing;
  for (const item of portalNavItems) item.disabled = busy || installing;
  lockUpdates();
}

function restoreFocus(id) {
  const active = document.activeElement;
  if (!id || (active !== document.body && active?.getClientRects().length && !active.disabled)) return;
  const trigger = element(id);
  (trigger.hidden || trigger.disabled ? element('refresh') : trigger).focus();
}

function option(id, value, hint) {
  const field = element(id);
  field.dataset.available = typeof value === 'boolean' ? 'yes' : 'no';
  field.checked = value === true;
  field.indeterminate = value == null;
  element(`${id}Hint`).textContent = hint;
}

async function refresh(message = '', origin) {
  pending = null;
  element('plan').hidden = true;
  lock(true);
  const [doctor, service, menu] = await Promise.allSettled(['doctor', 'service', 'menu'].map(id => request(id)));
  info = doctor.value;
  const startup = service.value;
  const managed = startup?.managed;
  const running = info?.status === 'running';
  const stopped = info?.status === 'stopped';
  element('message').textContent = message || '关闭窗口只会隐藏工作台，退出桌面应用不会停止本机服务。';
  let hint = '在后台提供模型接入，并同步受管配置。更改开关不会中断当前服务。';
  if (startup?.kind === 'unverified') hint = labels.STARTUP_UNVERIFIED;
  else if (!managed) hint = describe(service.reason || 'RUNTIME_NOT_CONFIGURED');
  option('service', managed && startup.kind !== 'unverified' ? startup.enabled : null, hint);
  option('menu', menu.value?.enabled, menu.status === 'fulfilled'
    ? '仅显示托盘或菜单栏图标，不弹出窗口，也不启动服务。' : describe(menu.reason));
  element('state').textContent = !info ? describe(doctor.reason) : running ? `运行中 · ${info.serverVersion ? `版本 ${info.serverVersion} · ` : ''}${info.active} 个活跃请求`
    : stopped ? '已停止。返回工作台后可以启动。' : '正在切换版本，请稍后重新检测。';
  const badge = element('serviceBadge');
  badge.className = `status-badge ${running ? 'running' : 'warning'}`;
  badge.textContent = !info ? '未检测到' : running ? '运行中' : stopped ? '已停止' : '切换中';
  const pulse = element('sidebarPulse');
  pulse.className = `pulse-dot ${running ? 'running' : 'stopped'}`;
  element('sidebarStatus').textContent = !info ? '未连接' : running
    ? `运行中${info.serverVersion ? ` · v${info.serverVersion}` : ''}` : stopped ? '已停止' : '正在切换版本';
  element('backLabel').textContent = running ? '返回工作台' : '返回启动页';
  for (const item of portalNavItems) {
    item.dataset.portalOffline = String(!running);
    item.title = running ? '' : '本机服务已停止，点击返回启动页';
  }
  if (info?.version) element('sidebarVersion').textContent = info.version;
  element('repair').hidden = !stopped || !(managed || ['RUNTIME_DAMAGED', 'M365_BROKER_NOT_INSTALLED'].includes(service.reason));
  element('update').hidden = element('rollback').hidden = !running || !managed;
  element('stop').hidden = !running;
  element('runtime').textContent = info ? `内置 Node.js ${info.node}` : describe(doctor.reason);
  element('github').textContent = !info ? '' : info.dependencies.githubCli
    ? '已找到 GitHub CLI。' : '使用 GitHub 账户需要 GitHub CLI。安装后点「重新检测」。';
  element('getCli').hidden = !info || info.dependencies.githubCli;
  element('broker').textContent = !info ? '' : info.platform !== 'win32' ? 'Microsoft 365 Copilot 仅在 Windows 上提供实验性支持。'
    : info.dependencies.m365Broker ? 'Microsoft 365 授权组件已加载，登录需另行确认。'
      : '无法加载 Microsoft 365 授权组件。请核对系统架构，再用对应的 Windows 安装包修复。';
  lock(false);
  restoreFocus(origin);
}

async function execute(action, proof) {
  lock(true);
  element('message').textContent = '正在处理，请稍候…';
  let message;
  try {
    await request(action, proof);
    message = action === 'repair' ? '已修复。服务仍为停止状态。' : '操作已完成。';
  } catch (code) {
    message = describe(code);
  }
  await refresh(message, action.split('-')[0]);
}

async function preview(action) {
  lock(true);
  try {
    const plan = action === 'stop' ? { planId: info.instance } : await request(action);
    if (plan.unchanged) {
      element('message').textContent = '服务已经使用当前安装版本。';
      return;
    }
    const describeVersion = version => `${version.version} · ${(version.revision ?? version.payloadSha256).slice(0, 10)}`;
    element('impact').textContent = action === 'stop'
      ? `停止后，外部客户端暂时无法调用模型。当前有 ${info.active} 个活跃请求，忙时不会强制停止。`
      : action === 'repair'
        ? `从本机安装包重建 ${describeVersion(plan.to)} 服务副本。保留原文件和端口 ${plan.port}，不启动服务。`
        : `从 ${describeVersion(plan.from)} 切换至 ${describeVersion(plan.to)}。服务会暂时停止，备份私有状态并核验目录。`;
    pending = { action, proof: plan.planId };
    element('plan').hidden = false;
  } catch (code) {
    element('message').textContent = describe(code);
  } finally {
    lock(false);
    if (pending) element('cancel').focus();
    else restoreFocus(action);
  }
}

for (const id of ['menu', 'service']) element(id).onchange = () => execute(`${id}-${element(id).checked ? 'on' : 'off'}`);
for (const id of actions) element(id).onclick = () => preview(id);
element('apply').onclick = () => execute(pending.action, pending.proof);
element('cancel').onclick = () => refresh('已取消，未执行更改。', pending.action);
element('refresh').onclick = () => refresh('已重新检测。', 'refresh');
element('back').onclick = () => openPortal();
for (const item of portalNavItems) {
  item.onclick = () => openPortal(item.dataset.portalView);
}
element('mobileMenu').onclick = () => document.body.classList.toggle('sidebar-open');
element('sidebarOverlay').onclick = () => document.body.classList.remove('sidebar-open');
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.isComposing) return;
  if (pending && !element('cancel').disabled) {
    event.preventDefault();
    element('cancel').click();
  } else if (document.body.classList.contains('sidebar-open')) {
    event.preventDefault();
    document.body.classList.remove('sidebar-open');
  }
});

const updateProblems = {
  offline: '暂时无法连接更新服务。请检查网络，稍后重试。',
  invalid: '更新信息校验失败，已阻止安装。请稍后重新检查。',
  replay: '收到过期或冲突的更新信息，已阻止安装。',
  incompatible: '此版本与当前系统或服务不兼容，未安装。',
  changed: '更新已变更或撤回，请重新检查后再确认。',
  corrupt: '更新文件不完整或验签失败，请重新检查并下载。',
  storage: '无法读写更新文件，请检查磁盘空间和当前用户权限。',
  platform: '无法确认发布者或安装位置。请使用官方安装包修复。',
  busy: '正在执行其他操作，请稍后重试。',
  'service-busy': '还有请求、授权、安装或同步任务。请等任务完成后再试。',
  'service-port': '无法确认原端口上的服务。请核对占用者，正常退出后再试。不会强制退出或更换端口。',
  'service-unverified': '无法核实服务副本或登录启动项。请重新检测；如果在终端运行了服务，请先在原终端正常停止。',
  'service-rolled-back': '新版服务未通过检查，已恢复原服务。请检查本机服务后再切换。',
  'service-startup': '未能确认登录启动项已切换。请检查旧登录项，再核对「登录时」的设置。',
  'service-recovery': '未能确认服务已恢复。请重新检测，核对服务状态和原端口后再启动。',
  install: '更新未完成，请重新检查或使用官方安装包修复。',
  unavailable: '无法读取更新状态，请重新打开桌面设置。',
};
const updateActions = { checkApp: 'check', downloadApp: 'download', installApp: 'install', laterApp: 'later', recoverApp: 'recover' };
let updateView;
let sending = false;
let updateTimer;
let readId = 0;

function working() {
  return ['checking', 'downloading', 'verifying', 'installing'].includes(updateView?.phase);
}

function lockUpdates() {
  const blocked = settingsBusy || Boolean(pending) || sending || working() || updateView?.phase === 'disabled';
  for (const id of Object.keys(updateActions)) element(id).disabled = blocked;
  element('autoDownload').disabled = blocked || !updateView;
}

function showUpdate(view) {
  const { current, phase, version, percent, problem, automatic, deferred, lastInstall, serviceProblem } = view;
  updateView = view;
  const messages = {
    idle: '可以检查是否有新版本。',
    disabled: '开发和验收版本不连接正式更新服务。',
    checking: '正在检查应用更新…',
    current: '暂无可用更新。',
    paused: '发布方已暂停更新，当前应用可继续使用。',
    available: `发现新版本 ${version}。`,
    downloading: `正在下载 ${version} · ${percent}%`,
    verifying: `正在核对 ${version} 的签名和发布者…`,
    ready: `新版 ${version} 已准备好。更新会短暂中断模型接入，正在运行的本机服务将在原端口重启。忙时不会安装。`,
    installing: `正在更新应用和本机服务至 ${version}，请等待应用重新打开。`,
    failed: updateProblems[problem],
  };
  const ready = phase === 'ready';
  const canDefer = ready || phase === 'available';
  const active = document.activeElement;
  element('appVersion').textContent = `当前桌面应用 ${current}`;
  element('installResult').hidden = lastInstall == null;
  element('installResult').classList.toggle('warning', lastInstall === false || Boolean(serviceProblem));
  const serviceHint = serviceProblem === 'service-busy' && lastInstall
    ? '服务仍在忙。任务结束后，请在下方切换本机服务版本；如服务已停，请返回工作台启动。'
    : updateProblems[serviceProblem] || updateProblems['service-recovery'];
  element('installResult').textContent = serviceProblem
    ? (lastInstall ? '桌面应用已更新。' : '上次更新未完成。') + serviceHint
    : lastInstall ? '上次更新已完成。' : '未能确认上次升级，请核对当前版本或重新安装。';
  element('updateMessage').classList.toggle('warning', phase === 'failed');
  element('updateMessage').textContent = (messages[phase] || updateProblems.unavailable)
    + (canDefer && deferred ? ' 已推迟提醒。' : '');
  element('downloadProgress').hidden = phase !== 'downloading';
  if (phase === 'downloading') element('downloadProgress').value = percent;
  element('autoDownload').checked = automatic;
  element('downloadApp').hidden = phase !== 'available';
  element('installApp').hidden = !ready;
  element('laterApp').hidden = !canDefer || deferred;
  element('recoverApp').hidden = !(lastInstall === false || ['platform', 'install', 'corrupt', 'storage'].includes(problem));
  lock(settingsBusy);
  if (active?.hidden && element('appUpdates').contains(active)) element('checkApp').focus();
}

async function updateApp(action = 'status') {
  const read = action === 'status';
  if (!read && sending) return;
  const origin = !read && element('appUpdates').contains(document.activeElement) ? document.activeElement.id : null;
  if (!read) {
    sending = true;
    lockUpdates();
  }
  const id = ++readId;
  const proof = ['install', 'download', 'later'].includes(action) ? updateView?.proof : null;
  clearTimeout(updateTimer);
  if (!read) updateTimer = setTimeout(() => updateApp(), 350);
  try {
    const view = await window.__TAURI__.core.invoke('desktop_update', { action, proof });
    if (!read || id === readId) {
      if (!read) readId++;
      showUpdate(view);
    }
  } catch (code) {
    if (typeof code !== 'string') throw code;
    if (!read || id === readId) {
      element('updateMessage').textContent = updateProblems[code] || updateProblems.unavailable;
      element('updateMessage').classList.add('warning');
      if (updateView) element('autoDownload').checked = updateView.automatic;
    }
  } finally {
    if (!read) sending = false;
    lockUpdates();
    if (origin) restoreFocus(element(origin).hidden ? 'checkApp' : origin);
    clearTimeout(updateTimer);
    if (!document.hidden && updateView?.phase !== 'disabled') {
      updateTimer = setTimeout(() => updateApp(), sending || working() ? 500 : 15000);
    }
  }
}

for (const [id, action] of Object.entries(updateActions)) element(id).onclick = () => updateApp(action);
element('autoDownload').onchange = event => updateApp(event.target.checked ? 'auto-on' : 'auto-off');
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(updateTimer);
  else void updateApp();
});
void updateApp();
void refresh();
