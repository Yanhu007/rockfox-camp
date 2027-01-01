export const VIEW_META = {
  overview: { title: '总览' },
  connections: { title: '供应商连接', eyebrow: '账户管理', subtitle: '管理已添加的账户，复制接入地址或设置供应商默认账户。' },
  models: { title: '模型目录', eyebrow: '供应商模型', subtitle: '按账户查看模型和 Gateway 支持的协议。内置目录不代表账户已获得模型权限。' },
  clients: { title: '客户端接入', eyebrow: '配置清单', subtitle: '预览变更、保留备份，再通过客户端完成一次原生验证。' },
  usage: { title: '用量与配额', eyebrow: 'ACCOUNT & GATEWAY', subtitle: '分别查看账户周期额度、官方账单和经过 Gateway 的真实 Token 消耗。' },
  diagnostics: { title: '请求诊断', eyebrow: '运行记录', subtitle: '默认关注异常；所有记录均已脱敏，不包含 Prompt 或响应正文。' },
  settings: { title: '系统信息' },
};

export const ERROR_LABELS = {
  DEV_OPERATION_DISABLED: 'Dev 仅连接 Agnes，不管理系统启动项或正式版服务。',
  RUNTIME_NOT_CONFIGURED: '请先通过 Rockfox Camp 桌面应用或已安装的 CLI 启动后台服务。',
  STANDALONE_RUNTIME_REQUIRED: '请使用 Rockfox Camp 桌面应用或已安装的 CLI 管理登录启动。',
  RUNTIME_DAMAGED: '服务副本未通过校验，请在桌面设置中修复。',
  RUNTIME_IDENTITY_INVALID: '服务副本与当前实例不匹配，请检查运行目录。',
  RUNTIME_DIRECTORY_UNSAFE: '运行目录或权限异常，请核对当前用户的安装位置和权限。',
  STARTUP_UNVERIFIED: '同名启动项与当前用户或服务不符，未修改。请核对高级信息中的启动项。',
  STARTUP_INSPECTION_FAILED: '无法核对登录启动项，请检查系统权限后重新检测。',
  STARTUP_CHANGED: '登录启动项已变化，请重新检测后再试。',
  STARTUP_BUSY: '已有登录启动请求正在等待确认，请先处理系统弹窗。',
  STARTUP_CHANGE_FAILED: '登录启动设置未通过复核，请重新检测并检查系统权限。',
  STARTUP_CONFIRMATION_FAILED: '无法打开系统确认窗口。请在本机桌面重试，或使用桌面设置。',
  STARTUP_CONFIRMATION_TIMEOUT: '确认超时，未更改登录启动设置。',
  OPERATION_CANCELLED: '已取消，未更改登录启动设置。',
  STATE_DIRECTORY_OPEN_FAILED: '无法打开数据目录，请在高级信息中核对路径和访问权限。',
  CLIENT_PLAN_EXPIRED: '接入计划已失效。请重新预览，确认当前配置后再继续。',
  INVALID_GITHUB_ACCOUNT: 'GitHub 账户无效，请重新选择账户并配置客户端。',
  INVALID_PROVIDER_ACCOUNT: '账户标识无效，请重新选择供应商账户。',
  ADMIN_SESSION_REQUIRED: '管理会话已过期，请刷新页面。',
  INVALID_ADMIN_ORIGIN: '仅允许来自本机控制台的请求。',
  ADMIN_CSRF_ORIGIN_REQUIRED: '管理操作缺少同源请求标识。',
  GITHUB_LOGIN_REQUIRED: 'GitHub 尚未通过 gh 登录。',
  GITHUB_PROVIDER_REQUIRED: '此操作仅适用于 GitHub 供应商。',
  GITHUB_CLI_NOT_FOUND: '未找到 GitHub CLI。请安装后回到供应商连接页面重新检测。',
  GITHUB_LOGIN_IN_PROGRESS: '该 GitHub 域已有登录流程正在进行。',
  GITHUB_LOGIN_ACCOUNT_MISMATCH: '本次授权身份与所选账户不一致，请核对 gh 的实际登录账户。',
  GITHUB_LOGIN_VERIFICATION_FAILED: '未能确认授权身份，请核对实际登录账户后重试。',
  GITHUB_ACCOUNT_CLASSIFICATION_REQUIRED: '请将该 github.com 账户明确归入 EMU 或 Personal Provider。',
  GITHUB_ACCOUNT_NOT_FOUND: '所选账户不属于当前 Provider。',
  PROVIDER_ACCOUNT_NOT_FOUND: '所选账户不属于当前 Provider。',
  PROVIDER_LOGIN_CONFIRMATION_REQUIRED: '请确认启动该 Provider 的登录流程。',
  PROVIDER_ACCOUNT_REMOVE_CONFIRMATION_REQUIRED: '请先确认删除该账户。',
  GITHUB_ACCOUNT_REMOVE_FAILED: '无法从本机 gh 凭据中移除该账户。',
  M365_LOGIN_REQUIRED: 'Microsoft 365 尚未登录。',
  ZHIPU_LOGIN_REQUIRED: '请先在「供应商连接」添加智谱 GLM 密钥。',
  INVALID_ZHIPU_API_KEY: '智谱密钥格式不正确，请重新粘贴完整密钥，不要包含空格或换行。',
  ZHIPU_ACCOUNT_EXISTS: '这把智谱密钥已添加，无需重复添加。',
  ZHIPU_DEFAULT_REQUIRED: '请指定智谱账户，或在对应账户的「更多」中选择「设为默认」。',
  ZHIPU_ENDPOINT_UNSUPPORTED: '智谱路由仅支持 Chat Completions、Responses 和 Messages。',
  ZHIPU_KEY_READ_FAILED: '无法读取智谱账户。请在系统信息中找到数据目录，检查 zhipu-accounts.json 的完整性和读取权限。',
  ZHIPU_KEY_WRITE_FAILED: '无法保存智谱账户，请检查本机数据目录的写入权限。',
  M365_PROVIDER_DISABLED: '当前平台不支持 M365 Copilot。',
  AGNES_LOGIN_REQUIRED: '未找到 Agnes API Key，请添加账户或更新认证。',
  INVALID_AGNES_API_KEY: '请粘贴完整的 Agnes API Key，不要包含 Bearer 前缀、空格或换行。',
  AGNES_KEY_INPUT_REQUIRED: '请在交互终端输入 Agnes API Key，或用 --key-stdin 从管道读取。',
  AGNES_KEYCHAIN_UNAVAILABLE: '无法访问系统凭据库，请确认凭据库已解锁并允许 Camp 访问后重试。',
  AGNES_VERIFICATION_FAILED: '无法验证 Agnes API Key，请检查网络连接后重试。',
  AGNES_ACCOUNT_BUSY: '正在更新 Agnes 账户，请稍后重试。',
  AGNES_ACCOUNT_WRITE_FAILED: '无法保存 Agnes 账户，请检查数据目录的写入权限。',
  INVALID_AGNES_ACCOUNTS: '无法读取 Agnes 账户信息，请检查数据目录中的 agnes-accounts.json。',
  CATALOG_HTTP_401: '供应商拒绝了认证信息，请检查凭据后重试。',
  CATALOG_HTTP_403: '当前凭据无权读取模型目录，请检查供应商的访问权限。',
  CATALOG_HTTP_429: '供应商限制了目录请求，请稍后重试。',
  INVALID_MODEL_CATALOG: '供应商返回的模型目录无效，请稍后重试。',
  INVALID_LOCAL_KEY: '本机密钥无效。',
  MODEL_NOT_FOUND: '所选模型不在实时目录中。',
  MODEL_WIRE_NOT_SUPPORTED: '所选模型不支持这个协议。',
  INCOMPLETE_MODEL_CATALOG: '模型目录不完整或处于陈旧缓存状态，为保护现有客户端配置已取消写入，请刷新确认目录完整后再重试。',
  CONFIG_FILE_CHANGED_SINCE_PREVIEW: '目标配置文件在预览后已被外部修改，请重新预览最新差异后再写入。',
  CLIENT_RESTART_CONFIRMATION_REQUIRED: '请先确认重启客户端应用。',
  CATALOG_STALE: '目录刷新失败，当前展示的是上次成功缓存。',
  CATALOG_SNAPSHOT_CHANGED: '读取分页目录期间快照发生变化，请重试。',
  CATALOG_PAGINATION_LIMIT_EXCEEDED: '模型目录分页超出安全上限。',
  CONCURRENCY_LIMIT_EXCEEDED: '本机并发请求已达上限，请稍后再试。',
  REMOTE_CONFIRMATION_REQUIRED: '请先确认远程访问或密钥变更。',
  REMOTE_KEY_LOCAL_CONTROL_ONLY: '为保护密钥安全，远程 API Key 仅支持在服务器本机 CLI 或桌面应用中生成与轮换。',
  REMOTE_PUBLIC_URL_REQUIRED: '开启远程访问前必须配置 https:// 公开地址。',
  INVALID_REMOTE_PUBLIC_URL: '公开地址必须是仅含协议与主机的 https:// 地址，例如 https://camp.example.com。',
  INVALID_REMOTE_TLS_CONFIG: 'TLS 证书与私钥路径必须同时提供或同时清空。',
  REMOTE_PORT_BUSY: '远程监听端口已被占用，未启动远程入口，本机服务不受影响。',
  REMOTE_TLS_ERROR: '无法读取或加载远程 TLS 证书与私钥，未启动远程入口。',
  REMOTE_KEY_NOT_FOUND: '未找到指定的远程 API Key。',
  REMOTE_KEY_REVOKED: '该远程 API Key 已撤销，不可恢复。',
  REMOTE_KEY_EXPIRED: '该远程 API Key 已过期。',
  REMOTE_RATE_LIMITED: '该远程 API Key 请求频率已达上限。',
  REMOTE_CONCURRENCY_LIMITED: '该远程 API Key 并发请求已达上限。',
  REMOTE_QUOTA_EXCEEDED: '该远程 API Key 周期请求额度已用尽。',
  REMOTE_GATEWAY_BUSY: '远程入口并发已满（已为本机预留容量），请稍后再试。',
  LIVE_RESPONSES_MODEL_REQUIRED: 'Codex 需要支持 Responses 的实时模型。',
  LIVE_CLAUDE_MESSAGES_MODEL_REQUIRED: '当前路由没有兼容 Anthropic Messages（/v1/messages）的可用模型，无法配置 Claude Desktop。',
  CLAUDE_MODEL_LIST_CHANGED: '兼容的 Messages 模型已变化，请在 Claude Desktop 的「配置」中确认更新模型列表。',
  CLAUDE_TOO_MANY_MODELS: '兼容模型超过 Claude Desktop 显式列表的 200 项上限，请在高级配置中指定账户。',
  CODEX_PROVIDER_ALREADY_CONFIGURED: 'Codex 已存在本地 Gateway 配置，可先检查当前选择。',
  CLAUDE_BOOTSTRAP_CONFIGURATION_PRESENT: 'Claude 存在 Bootstrap 配置，请先在客户端中处理。',
  VSCODE_MANUAL_SECRET_REQUIRED: 'VS Code 必须使用原生 Secret Storage，不能在网页写入密钥。',
  VSCODE_GROUP_NOT_FOUND: '未在 VS Code 配置中找到 Rockfox Camp 组。请先在 VS Code 中添加名为 Rockfox Camp 的 Custom Endpoint 组并填写密钥，再回来点「一键写入模型并接入」。',
  VSCODE_COMPATIBLE_MODEL_REQUIRED: '此供应商暂无可用于 VS Code 的兼容模型，请刷新目录或切换供应商。',
  CONFIGURATION_CONFIRMATION_REQUIRED: '请先确认配置变更。',
  CLIENT_HUB_UNREADABLE: '无法读取我的客户端列表，请检查状态目录里的 client-hub.json。',
  CLIENT_STATE_WRITE_FAILED: '客户端状态未能保存，请检查本机状态目录权限。',
  CLIENT_ALREADY_INSTALLED: '已发现客户端，未覆盖现有安装。请重新检测。',
  CLIENT_MANUAL_INSTALL_REQUIRED: '该平台或客户端需要从官方渠道手动安装。',
  CLIENT_PACKAGE_TOO_LARGE: '安装包超出大小限制，已停止下载或解压。',
  CLIENT_ARCHIVE_INVALID: '安装包格式不正确，已停止安装。',
  CLIENT_INSTALL_BUSY: '安装正在进行，请等待当前步骤结束。',
  CLIENT_STATE_CHANGED: '客户端运行状态或配置有变化。已重新检测，请核对后再操作。',
  CLIENT_OPEN_UNAVAILABLE: '当前环境无法直接打开客户端，请在本机手动启动。',
  CLIENT_RUNNING_UNKNOWN: '无法确认应用是否正在运行。请在本机检查应用窗口，然后重新检测；不要重复启动。',
  CLIENT_INSTALLATION_AMBIGUOUS: '检测到多个安装渠道，无法唯一确认正在使用的实例。请检查应用窗口后重新检测。',
  CLIENT_ACTIVATION_UNAVAILABLE: '未找到应用的系统启动入口。请检查 Windows 开始菜单中的应用，或通过官方渠道修复安装。',
  CLIENT_ACTIVATION_FAILED: 'Windows 未能激活应用。请从开始菜单尝试打开应用，再重新检测。',
  CLIENT_WINDOW_UNAVAILABLE: '当前未找到可操作的应用窗口。请从任务栏返回应用；如需重启，请保存工作后在应用中正常退出，再重新检测。',
  CLIENT_QUIT_FAILED: '应用未接受退出请求。配置已保留，请保存工作并在应用中正常退出。',
  CLIENT_STORE_QUIT_UNAVAILABLE: '无法确认 ChatGPT 的退出命令。请先打开应用再重新检测；若仍不可用，请保存工作，在「文件」菜单退出后再从列表启动。',
  CLIENT_QUIT_TIMEOUT: '等待应用退出超时，未启动新实例。请处理应用窗口中的提示后重新检测。',
  CLIENT_START_UNVERIFIED: '已请求启动，但未确认桌面进程。请先检查应用窗口，再重新检测。',
  CLIENT_FOCUS_UNAVAILABLE: '当前窗口管理器无法聚焦此应用，请切换到已有窗口。',
  CLIENT_MANUAL_QUIT_REQUIRED: '请保存工作并正常退出应用，再从接入中心启动。',
  ANTIGRAVITY_MODEL_REQUIRED: '兼容模型超过 32 个，请明确选择一个模型。',
  CLIENT_OPEN_FAILED: '打开应用失败，请检查系统权限或手动打开。',
  CLIENT_BUSY: '客户端正在启动或安装，请稍后再试。',
  CLIENT_CONFIGURATION_NOT_FOUND: '未检测到完整的本网关配置，请核对地址、模型 ID 和接口类型。',
  CLIENT_CONFIGURATION_INVALID: '客户端的协议或认证设置不匹配，请检查并修复配置后再启动。',
  INVALID_CLAUDE_CONFIG_LIBRARY: 'Claude Desktop 的配置库格式无效。请先在应用中检查配置；网关不会覆盖该配置库。',
  INVALID_CLAUDE_CODE_SETTINGS: '~/.claude/settings.json 格式无效，请检查 JSON 语法。',
  CLIENT_NOT_INSTALLED: '客户端尚未安装或无法读取版本号，请先安装或重新检测。',
  CLIENT_ALREADY_UP_TO_DATE: '当前已是官方最新版本，无需升级。',
  CLIENT_UPDATE_CHECK_FAILED: '暂时无法检查官方最新版本，请稍后重试。',
  CLIENT_REPLACE_CONFIRMATION_REQUIRED: '请确认切换现有配置后再接入。',
  CLIENT_IDENTITY_MISMATCH: '应用标识与官方客户端不一致，请检查安装来源。',
  CLIENT_DETECTION_FAILED: '无法确认安装状态，请检查应用位置、签名和权限。',
  CLIENT_RELEASE_INVALID: '官方发布信息不完整或与此平台不兼容，已停止安装。',
  CLIENT_RELEASE_CHANGED: '发行版本有变化，请重新预览安装计划。',
  CLIENT_NOT_MISSING: '客户端安装状态已变化，请重新检测。',
  CLIENT_CHECKSUM_FAILED: '文件摘要与官方清单不一致，已停止安装。',
  CLIENT_SIGNATURE_FAILED: '未通过发布者签名、版本或系统信任校验，已停止安装。',
  CLIENT_NONSTANDARD_LOCATION: '检测到用户目录中的应用，未重复安装。请确认其安装位置。',
  CLIENT_INSTALL_INTERRUPTED: '安装已中断，请重新检测后决定是否继续。',
  CLIENT_INSTALL_FAILED: '未能完成安装，请检查网络和目录权限。',
  CLIENT_DOWNLOAD_FAILED: '下载失败，请检查网络或使用官方安装页面。',
  CLIENT_INSTALL_NOT_VERIFIED: '安装后未能确认客户端可用，请重新检测。',
  ANTIGRAVITY_CLI_NOT_FOUND: '未找到 agy。请安装 Antigravity CLI 1.2.15+，再点「重新检测」。可先保存配置。',
  ANTIGRAVITY_CLI_UNSUPPORTED_PLATFORM: 'agy 启动器支持 Windows x64 / ARM64、macOS ARM64 和 Linux x64。',
  ANTIGRAVITY_APP_NOT_VERIFIED: '未找到或无法验证 Antigravity App，请检查官方安装位置、发布者和版本。',
  ANTIGRAVITY_APP_UPDATE_REQUIRED: '请更新 Antigravity App 至 2.15.0 或更高版本。',
  ANTIGRAVITY_APP_EXITED: '应用启动后立即退出，请完全退出已有实例后重试。',
  ANTIGRAVITY_QUIT_FAILED: '应用未退出。请保存工作并手动退出后再启动。',
  ANTIGRAVITY_GATEWAY_CONFLICT: '检测到已有网关或托管策略，未切换网关。请核对环境变量或联系管理员。',
  ANTIGRAVITY_MANAGED_SETTINGS_UNREADABLE: '无法检查企业托管设置，已取消启动。',
  ANTIGRAVITY_CHAT_MODEL_REQUIRED: '当前路由下没有匹配的 Chat Completions 模型，请检查模型目录。',
  ANTIGRAVITY_CONFIG_UNREADABLE: '无法读取已保存的 Antigravity 选择，请检查 Rockfox 状态目录。',
  ANTIGRAVITY_ISOLATED_HOME: '隔离环境不会启动本机客户端。',
  ANTIGRAVITY_INSPECTION_FAILED: '无法检查客户端，请检查安装情况后重试。',
  ANTIGRAVITY_TERMINAL_TIMEOUT: '未能确认终端启动，请检查终端权限或使用手动启动命令。',
  ANTIGRAVITY_TLS_SETUP_FAILED: '无法启用本机 HTTPS，请检查 OpenSSL 和状态目录权限。',
  ANTIGRAVITY_PORT_BUSY: 'Antigravity 原 HTTPS 端口被占用。请释放端口后重试，网关不会自动更换地址。',
  ANTIGRAVITY_IDENTITY_UNREADABLE: '无法读取 Antigravity 的 HTTPS 身份，请检查状态目录或恢复备份。',
  ANTIGRAVITY_CERT_EXPIRED: 'Antigravity 本机证书已过期。请按部署手册轮换证书并重新启动客户端。',
  ANTIGRAVITY_ENDPOINT_UNAVAILABLE: 'Antigravity HTTPS 入口不可用，请检查网关服务和状态目录。',
  ANTIGRAVITY_LAUNCH_FAILED: '未能启动客户端，请检查本机安装和运行权限。',
  ANTIGRAVITY_BUSY: '该客户端正在配置或启动，请稍后再试。',
  SMOKE_CONFIRMATION_REQUIRED: '请确认发起固定的合成测试。',
  ADMIN_REQUEST_TOO_LARGE: '管理请求超过大小限制。',
  SMOKE_INVALID_RESPONSE: '响应未完成或缺少该协议所需的有效结果，不代表模型一定不可用。',
  WINDOWS_PRIVATE_WRITE_FAILED: '无法安全写入 Windows 文件，请检查目录、访问权限，或是否被其他进程占用。',
  REQUEST_TIMEOUT: '请求超时。',
  GATEWAY_BUSY: '网关并发已满。',
  UPSTREAM_REJECTED: '上游拒绝了请求。请核对模型权限、协议与已发送参数。',
  WEB_SEARCH_UNAVAILABLE: '当前模型接入方式无法执行必需的网页搜索。请改用支持原生网页搜索的模型。',
  UNSUPPORTED_RESPONSES_TOOL: '本次工具或工具选择无法转换。请使用原生支持该工具的模型。',
  UNSUPPORTED_RESPONSES_INPUT: '本次输入或请求选项无法转换。请检查输入类型或改用原生 Responses 模型。',
  RESPONSES_HISTORY_REQUIRED: '当前接入方式不保存会话。请发送完整历史，或新建会话。',
  INVALID_TOOL_HISTORY: '工具调用与返回结果不匹配。请核对会话历史或新建会话。',
  INVALID_UPSTREAM_TOOL_CALL: '模型返回的工具名称或参数无效，网关未交付工具调用。请检查工具定义。',
  UPSTREAM_INCOMPLETE: '模型因输出上限或内容过滤而提前停止。请检查已收到的内容。',
  UPSTREAM_DOMAIN_FAILURE: '上游报告错误或回复格式异常。请打开请求详情查看原因。',
  INCOMPLETE_UPSTREAM_STREAM: '上游在完整结束前断开。请检查已收到的内容。',
  PROVIDER_CHECK_FAILED: '供应商目录查询失败。',
  COPILOT_QUOTA_HTTP_401: 'GitHub 凭据已失效，请重新登录 gh。',
  COPILOT_QUOTA_HTTP_403: '当前 GitHub 账户不能读取 Copilot 周期额度。',
  COPILOT_FEATURE_NOT_AUTHORIZED: '账户已登录，但组织策略未允许当前 Copilot API/CLI 功能。',
  INVALID_COPILOT_QUOTA: 'Copilot 返回了不可用的周期额度结构。',
  BILLING_ACCOUNT_REQUIRED: '请选择账单作用域。',
  INVALID_BILLING_ACCOUNT: '账单账户名称无效。',
  INVALID_BILLING_SCOPE: '账单作用域无效。',
  INVALID_BILLING_PERIOD: '账单月份无效。',
};

export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]);
}

export function icon(name, extra = '') {
  return `<svg aria-hidden="true" ${extra}><use href="#icon-${name}"></use></svg>`;
}

export function errorMessage(error) {
  return ERROR_LABELS[error?.code] || error?.message || '操作失败，请查看诊断日志。';
}

export function statusLabel(status) {
  return {
    success: '成功',
    connected: '已连接',
    configured: '已配置',
    running: '运行中',
    enabled: '已启用',
    disabled: '已禁用',
    unknown: '未核验',
    unverified: '待验证',
    unsupported: '当前平台不支持',
    not_configured: '未配置',
    stale: '目录陈旧',
    rate_limited: '请求受限',
    policy_blocked: '策略受限',
    auth_error: '需要重新认证',
    error: '异常',
    failure: '失败',
    partial: '部分失败',
    timeout: '超时',
    cancelled: '已取消',
    neutral: '未执行',
    degraded: '已停止新请求',
  }[status] || status || '未知';
}

export function statusBadge(status) {
  const style = { enabled: 'configured', disabled: 'not_configured', unknown: 'neutral' }[status] || status || 'neutral';
  return `<span class="status-badge ${esc(style)}">${esc(statusLabel(status))}</span>`;
}

export function actionLabel(action) {
  return {
    health: '健康检查',
    models: '模型目录',
    model: '模型详情',
    messages: 'Messages',
    responses: 'Responses',
    tokens: 'Token 计数',
    chat: 'Chat Completions',
    embeddings: 'Embedding',
    images: 'Image Gen',
    decisions: 'Decision',
    systemone: 'SystemOne',
    'client-sync': '客户端同步',
    'login-m365': 'M365 登录',
  }[action] || (action === 'unknown' ? '内部请求' : action || '未知操作');
}

export function outcomeLabel(outcome) {
  return outcome === 'success' ? '成功' : statusLabel(outcome);
}

export function formatTime(value, withDate = false) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return '—';
  return new Intl.DateTimeFormat('zh-CN', withDate
    ? { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }
    : { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(date);
}

export function relativeTime(value) {
  if (!value) return '尚未执行';
  const elapsed = Date.now() - Date.parse(value);
  if (!Number.isFinite(elapsed) || elapsed < 0) return formatTime(value);
  if (elapsed < 60_000) return '刚刚';
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)} 分钟前`;
  if (elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)} 小时前`;
  return `${Math.floor(elapsed / 86_400_000)} 天前`;
}

export function formatDuration(value) {
  if (!Number.isFinite(value)) return '—';
  if (value < 1000) return `${Math.round(value)} ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)} s`;
  return `${(value / 60_000).toFixed(1)} min`;
}

export function formatUptime(seconds) {
  if (!Number.isFinite(seconds)) return '—';
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor(seconds % 86_400 / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  if (days) return `${days} 天 ${hours} 小时`;
  if (hours) return `${hours} 小时 ${minutes} 分钟`;
  return minutes ? `${minutes} 分钟` : '不到 1 分钟';
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '—';
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / 1024 / 1024)} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${bytes} B`;
}

export function formatTokens(value) {
  if (!Number.isFinite(value)) return '—';
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(value >= 10_000_000_000 ? 0 : 1)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(value >= 100_000 ? 0 : 1)}K`;
  return Math.round(value).toLocaleString('zh-CN');
}

export function formatPercent(value, fraction = 0) {
  return Number.isFinite(value) ? `${value.toFixed(fraction)}%` : '—';
}

export function formatQuantity(value) {
  return Number.isFinite(value)
    ? value.toLocaleString('zh-CN', { maximumFractionDigits: 3 })
    : '—';
}

export function formatHistoryNotice(history, since = Date.now() - 86_400_000) {
  if (!history) return '';
  const { omittedRequests, malformed, truncated, loadedRecords, earliestRecordAt } = history;
  const notes = [];
  if (omittedRequests > 0) {
    notes.push(`仅统计最近 ${formatQuantity(loadedRecords)} 条日志，本时段有 ${formatQuantity(omittedRequests)} 次调用未计入。`);
  } else if (omittedRequests === undefined && truncated && !(Date.parse(earliestRecordAt) <= since)) {
    // Older servers report only the unfiltered audit window.
    notes.push(`仅统计最近 ${formatQuantity(loadedRecords)} 条日志，较早的调用可能未计入。`);
  }
  if (malformed > 0) notes.push(`已跳过 ${formatQuantity(malformed)} 条无法解析的日志。`);
  return notes.join('');
}

export function formatAmount(value) {
  return Number.isFinite(value)
    ? value.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 3 })
    : '—';
}

export function planLabel(plan) {
  if (!plan) return 'GitHub Copilot';
  const normalized = String(plan)
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map(part => part[0].toUpperCase() + part.slice(1).toLowerCase())
    .join(' ');
  return /\bcopilot\b/i.test(normalized) ? normalized : `Copilot ${normalized}`;
}

export function rangeLabel(range) {
  return { '1h': '最近 1 小时', '24h': '最近 24 小时', '7d': '最近 7 天', '30d': '最近 30 天' }[range]
    || range;
}

export function pageHeader(meta, actions = '') {
  return `<section class="page-header">
    <h1>${esc(meta.title)}</h1>
    ${actions ? `<div class="page-actions">${actions}</div>` : ''}
  </section>`;
}

export function emptyState(title, description, action = '', compact = false) {
  return `<div class="empty-state ${compact ? 'compact' : ''}">
    <div>
      <div class="empty-state-icon">${icon('activity')}</div>
      <h3>${esc(title)}</h3>
      <p>${esc(description)}</p>
      ${action}
    </div>
  </div>`;
}

export function overviewMetric(label, value, detail) {
  return `<div class="overview-metric">
    <span>${esc(label)}</span>
    <strong>${esc(value)}</strong>
    <small>${esc(detail)}</small>
  </div>`;
}

export function codeBlock(value) {
  return `<div class="code-wrap"><pre class="code-block">${esc(value)}</pre><button class="code-copy" data-action="copy-text" data-text="${esc(value)}" aria-label="复制内容">${icon('copy')}</button></div>`;
}

export function logDetailRow(label, value) {
  return `<div class="key-value-row"><dt>${esc(label)}</dt><dd class="mono">${esc(value)}</dd></div>`;
}

export function modelLimit(label, value, suffix = '') {
  const formatted = Number.isFinite(value) ? Number(value).toLocaleString('zh-CN') : String(value ?? '—');
  return `<div><span>${esc(label)}</span><strong>${esc(formatted)}${suffix ? `<small>${esc(suffix)}</small>` : ''}</strong></div>`;
}

export function capabilityLabel(value) {
  return {
    tool_calls: '工具调用',
    parallel_tool_calls: '并行工具',
    structured_outputs: '结构化输出',
    vision: '视觉输入',
    streaming: '流式输出',
  }[value] || value.replaceAll('_', ' ');
}
