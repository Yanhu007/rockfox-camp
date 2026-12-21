const start = document.querySelector('#start');
const retry = document.querySelector('#retry');
const heading = document.querySelector('h1');
const detail = document.querySelector('#detail');
const notices = {
  SERVER_NOT_RUNNING: ['本机服务已停止', '启动后即可使用工作台。模型目录变化时，Camp 会同步已接入的 Codex 和 VS Code 模型配置。退出桌面应用不会停止服务。'],
  SERVER_BUSY: ['本机服务正在切换', '请稍等片刻，然后重新检测。'],
  SERVER_PORT_IN_USE: ['服务端口已被占用', '请先确认并正常停止占用端口的旧服务，再启动 Camp。不会替换其他程序或更换端口。'],
  CONTROL_VERSION_MISMATCH: ['服务版本不兼容', '请将桌面应用和本机服务更新到兼容版本，然后重新检测。'],
  RUNTIME_UNAVAILABLE: ['运行文件缺失或不可用', '请重新安装 Rockfox Camp 桌面应用，然后重新检测。无需单独安装 Node.js。'],
  RUNTIME_DAMAGED: ['服务运行文件已变化', '请保留用户数据，使用可信安装包修复服务后重新检测。'],
  RUNTIME_INCOMPATIBLE: ['已安装服务版本不兼容', '请核对已安装版本并安全升级，不要删除已有配置。'],
  RUNTIME_DIRECTORY_UNSAFE: ['无法安全访问服务目录', '请检查当前用户的安装目录权限后重试。'],
  LEGACY_MIGRATION_REQUIRED: ['检测到旧版登录启动项', '请按部署手册正常停止旧服务，再用 rockfox-camp service migrate --plan 查看迁移影响。不会自动覆盖现有启动项。'],
  STARTUP_UNVERIFIED: ['无法核对登录启动项', '请先检查当前用户的登录启动设置。未修改系统任务或更换端口。'],
  STARTUP_INSPECTION_FAILED: ['无法检查登录启动设置', '请检查当前用户的任务计划程序或 LaunchAgent 权限，然后重新检测。'],
  SERVER_START_FAILED: ['本机服务未能启动', '请检查当前用户的数据目录和访问权限，然后重试。'],
  PORTAL_UNAVAILABLE: ['工作台未能打开', '请重新检测本机服务。'],
};

async function connect(requestStart) {
  start.hidden = retry.hidden = true;
  heading.textContent = requestStart ? '正在启动本机服务…' : '正在连接本机服务…';
  detail.textContent = '正在检查这台电脑上运行的 Camp。';
  try {
    await window.__TAURI__.core.invoke('connect', { start: requestStart });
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
retry.onclick = () => connect(false);
void connect(false);
