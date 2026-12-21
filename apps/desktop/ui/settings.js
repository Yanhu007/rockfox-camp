const element = id => document.getElementById(id);
const request = (action, proof = null) => window.__TAURI__.core.invoke('settings_action', { action, proof });
const labels = {
  INSTALLED_APP_REQUIRED: '请在安装后的桌面应用中设置。',
  MENU_STARTUP_FAILED: '无法更改系统菜单的登录启动项。请检查系统权限后重试。',
  RUNTIME_NOT_CONFIGURED: '返回工作台并启动本机服务后，即可设置。',
  RUNTIME_DAMAGED: '服务副本校验失败，请在下方修复。',
  RUNTIME_UNAVAILABLE: '无法加载应用内置组件，请重新安装桌面应用。无需另外安装 Node.js。',
  RUNTIME_INCOMPATIBLE: '运行目录版本不兼容，请先核实原安装版本。',
  RUNTIME_NO_ROLLBACK: '没有可回退的兼容版本。',
  RUNTIME_PLAN_CHANGED: '计划已失效，请重新预览。',
  RUNTIME_REPAIR_REQUIRES_STOP: '请先停止本机服务，再修复副本。',
  RUNTIME_REPAIR_FAILED: '修复副本未通过检查。原文件未替换，请核对应用安装。',
  RUNTIME_ROLLED_BACK: '切换失败，已重新启动原版本。',
  RUNTIME_RECOVERY_REQUIRED: '未能确认恢复，请核对私有备份和运行目录，不要重复操作。',
  LEGACY_STARTUP_BUSY: '请正常停止旧服务或旧计划任务。macOS 还需卸载已加载的旧 LaunchAgent。',
  MIGRATION_NOT_APPLIED: '迁移未完成，已保留或恢复原登录启动项。',
  SERVER_BUSY: '仍有请求、授权、安装或同步在进行。请稍后再试。',
  SERVER_INSTANCE_CHANGED: '服务实例已变化，请重新检测。',
  STARTUP_UNVERIFIED: '无法确认现有启动项属于当前用户和服务，未修改。',
  STARTUP_INSPECTION_FAILED: '无法读取登录启动项，请检查系统权限。',
  STARTUP_CHANGE_FAILED: '无法核对登录启动项变更，请检查系统设置。',
};
const describe = code => labels[code] ?? '操作未完成，请重新检测并检查本机安装和权限。';
const actions = ['stop', 'repair', 'migrate', 'update', 'rollback'];
let pending;
let info;

function lock(busy) {
  const blocked = busy || Boolean(pending);
  for (const id of [...actions, 'refresh']) element(id).disabled = blocked;
  for (const id of ['menu', 'service']) element(id).disabled = blocked || element(id).dataset.available !== 'yes';
  for (const id of ['apply', 'cancel']) element(id).disabled = busy;
  element('back').hidden = busy;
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
  const legacy = startup?.kind === 'legacy';
  const managed = startup?.managed;
  const running = info?.status === 'running';
  const stopped = info?.status === 'stopped';
  element('message').textContent = message || '两项设置分别生效。关闭窗口只会隐藏工作台。';
  let hint = '在后台提供模型接入，并同步受管配置。更改开关不会中断当前服务。';
  if (legacy) hint = '检测到旧版启动项。先预览迁移，不会自动覆盖。';
  else if (startup?.kind === 'unverified') hint = labels.STARTUP_UNVERIFIED;
  else if (!managed) hint = describe(service.reason || 'RUNTIME_NOT_CONFIGURED');
  option('service', managed && !legacy ? startup.enabled : null, hint);
  option('menu', menu.value?.enabled, menu.status === 'fulfilled'
    ? '仅显示托盘或菜单栏图标，不弹出窗口，也不启动服务。' : describe(menu.reason));
  element('state').textContent = !info ? describe(doctor.reason) : running ? `运行中 · ${info.active} 个活跃请求`
    : stopped ? '已停止。返回工作台后可以启动。' : '正在切换版本，请稍后重新检测。';
  element('migrate').hidden = !legacy || !stopped;
  element('repair').hidden = !stopped || !(managed || ['RUNTIME_DAMAGED', 'M365_BROKER_NOT_INSTALLED'].includes(service.reason));
  element('update').hidden = element('rollback').hidden = !running || !managed;
  element('stop').hidden = !running;
  element('runtime').textContent = info ? `Camp ${info.version} · 内置 Node.js ${info.node}` : describe(doctor.reason);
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
      : action === 'migrate'
        ? `备份并迁移原登录启动项，保留端口 ${plan.port} 及登录启动${plan.enabled ? '开启' : '关闭'}设置。将启动服务并核对模型目录。`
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
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.isComposing || !pending || element('cancel').disabled) return;
  event.preventDefault();
  element('cancel').click();
});
void refresh();
