const start = document.querySelector('#start');
const retry = document.querySelector('#retry');
const heading = document.querySelector('h1');
const detail = document.querySelector('#detail');
let previousPlan;
const notices = {
  DEV_SERVER_REQUIRED: ['开发服务已断开', '请退出 Rockfox Camp Dev，在项目目录重新运行 npm run dev:desktop。'],
  SERVER_NOT_RUNNING: ['本机服务已停止', '启动后即可使用工作台。模型目录变化时，Camp 会同步已接入的 Codex 和 VS Code 模型配置。退出桌面应用不会停止服务。'],
  SERVER_BUSY: ['本机服务正在忙', '请等请求、授权、安装或同步任务结束后再试。不会强制关闭服务。'],
  SERVER_PORT_IN_USE: ['服务端口已被占用', '无法确认占用者是受管的旧版 Camp。请先核对并正常退出占用端口的程序，再启动 Camp。不会强制退出或更换端口。'],
  SERVER_STOP_TIMEOUT: ['旧版服务尚未退出', '请等待旧服务退出，再重新检测。不会强制退出或启动第二个服务。'],
  SERVER_STOP_UNVERIFIED: ['无法确认旧版服务已退出', '请核对旧版服务的状态和端口，再重新检测。'],
  RUNTIME_IDENTITY_INVALID: ['无法核实原服务', '请检查旧服务的启动方式和运行目录。不会停止未核实的程序。'],
  RUNTIME_PLAN_CHANGED: ['服务或启动项已变化', '请重新检测，再确认要切换的服务。'],
  RUNTIME_ROLLED_BACK: ['新版服务未通过检查', '已恢复原服务。请核对服务配置后重试。'],
  RUNTIME_RECOVERY_REQUIRED: ['无法确认服务已恢复', '请核对本机服务和原端口，保留原数据和备份。'],
  STARTUP_CHANGED: ['登录启动项已变化', '请核对旧登录启动项与桌面设置，再重新检测。'],
  STARTUP_CHANGE_FAILED: ['未能切换登录启动项', '请核对旧登录启动项，并在「桌面设置 → 登录时」检查新版服务。'],
  CONTROL_VERSION_MISMATCH: ['服务版本不兼容', '请将桌面应用和本机服务更新到兼容版本，然后重新检测。'],
  RUNTIME_UNAVAILABLE: ['运行文件缺失或不可用', '请重新安装 Rockfox Camp 桌面应用，然后重新检测。无需单独安装 Node.js。'],
  RUNTIME_DAMAGED: ['服务运行文件已变化', '打开「桌面设置」，检查并修复服务副本。不会删除用户数据。'],
  RUNTIME_INCOMPATIBLE: ['已安装服务版本不兼容', '请核对已安装版本并安全升级，不要删除已有配置。'],
  RUNTIME_DIRECTORY_UNSAFE: ['无法安全访问服务目录', '请检查当前用户的安装目录权限后重试。'],
  STARTUP_UNVERIFIED: ['无法核对登录启动项', '请先检查当前用户的登录启动设置。未修改系统任务或更换端口。'],
  STARTUP_INSPECTION_FAILED: ['无法检查登录启动设置', '请检查当前用户的任务计划程序或 LaunchAgent 权限，然后重新检测。'],
  SERVER_START_FAILED: ['本机服务未能启动', '请检查当前用户的数据目录和访问权限，然后重试。'],
  PORTAL_UNAVAILABLE: ['工作台未能打开', '请重新检测本机服务。'],
};

async function connect(requestStart, openWithoutUpdate = false) {
  const pending = requestStart ? previousPlan : null;
  const proof = pending?.id ?? null;
  const action = openWithoutUpdate ? 'open' : pending?.kind ?? null;
  previousPlan = null;
  start.hidden = retry.hidden = true;
  start.textContent = '启动本机服务';
  retry.textContent = '重新检测';
  heading.textContent = action === 'update' ? '正在升级本机服务…'
    : proof ? '正在切换本机服务…'
      : requestStart ? '正在启动本机服务…' : '正在连接本机服务…';
  detail.textContent = action === 'update'
    ? '正在备份状态、核验新版服务并在原端口启动。'
    : '正在检查这台电脑上运行的 Camp。';
  try {
    const offer = await window.__TAURI__.core.invoke('connect', { start: requestStart, proof, action });
    if (offer?.planId && offer.kind === 'update') {
      previousPlan = { id: offer.planId, kind: 'update' };
      heading.textContent = `本机服务仍为旧版 ${offer.from}`;
      detail.textContent = `当前桌面应用为 ${offer.to}。确认后会在原端口 ${offer.port} 将本机服务升级至 ${offer.to}，保留账户与配置；过程会短暂中断模型接入。`;
      start.textContent = `升级至 ${offer.to} 并打开`;
      retry.textContent = '暂不升级，打开工作台';
      start.hidden = retry.hidden = false;
      retry.focus();
    } else if (offer?.planId) {
      previousPlan = { id: offer.planId, kind: 'legacy' };
      heading.textContent = `旧版 Camp ${offer.version} 仍在运行`;
      detail.textContent = '切换会正常停止旧服务，在原端口启动新版。'
        + (offer.transferStartup ? '登录自启将转到新版。' : '')
        + '旧数据会保留，不自动导入。请在新版重新连接账户、接入客户端。';
      start.textContent = '停止旧版并启动新版';
      start.hidden = retry.hidden = false;
      retry.focus();
    }
  } catch (code) {
    const notice = Object.hasOwn(notices, code) ? notices[code]
      : ['无法验证本机服务', '请检查当前用户的 Camp 安装和访问权限，再重新检测。未连接到其他程序。'];
    [heading.textContent, detail.textContent] = notice;
    start.hidden = !['SERVER_NOT_RUNNING', 'SERVER_PORT_IN_USE', 'SERVER_START_FAILED'].includes(code);
    retry.hidden = false;
    (start.hidden ? retry : start).focus();
  }
}

start.onclick = () => connect(true);
retry.onclick = () => connect(false, previousPlan?.kind === 'update');
void connect(false);
