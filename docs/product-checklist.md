# Rockfox Camp CLI 与 App 实施 Checklist

依据：[产品方案](product-plan.md) · [工程手册](engineering-handbook.md) · [客户端接入](client-hub.md) · [现有 CI 与发布规范](ci-and-release.md)

**本文件是唯一待办清单。** 新任务登记在下方对应平台或共用区，完成时在同一提交补充证据，按项合入 `main`。方案与手册只描述要求和操作。M0–M4 保留历史证据，勾选只代表所列范围。用编号查找对应提交，例如 `git log --oneline --grep=M1.1`。

**先共用，再适配。** Windows 和 macOS 共用业务逻辑、交互、错误语义、验收用例和通过标准。只有已核实的系统接口差异进入适配层。证据按系统、架构、版本和环境分别登记；模拟、托管机、真机三者不能相互替代。

## 待办总表

优先 **Windows x64**，其次 **macOS ARM64**。`待验` 表示要在对应设备执行；`待条件` 须先满足列出的前提；`Hold` 表示暂不执行，不代表不支持。暂停真机验收不改变四目标构建、签名及发布矩阵。本清单不授权发版、修改个人配置或访问真实推理服务。

### Windows x64 · 本机

- [x] **Dev · 与正式版并行** 2026-12-26，Windows x64 在已安装的正式版运行时执行 `npm run dev:desktop`。[独立窗口](../apps/desktop/examples/dev.rs)成功加载 Dev 工作台，仅列出 Agnes；再次执行复用同一个 Dev 窗口和服务。正式版窗口、服务进程及 `18189` 端口归属未变。未登录、未发起真实推理。
- [x] **Dev · 直接重开** 2026-12-27，Windows x64 直接打开工作树构建的 `rockfox-camp-dev.exe`，新实例复用原 Dev 端口和账户，正式版 `18189` 进程未变。实际「继续接入」进入 Claude Desktop 确认页，计划指向 `ClaudeSetup-*.exe`，未提交安装。[临时目录回归](../test/camp-server.test.mjs)另核对重复连接复用服务、关闭非所有者不影响原实例，所有者断开释放服务。macOS 两架构及 Windows ARM64 直接重开实机验收 Hold。
- [x] **W1 · 正式安装身份** 2026-12-25，Windows x64（系统构建 26300），已安装 [v0.1.3](https://github.com/Yanhu007/rockfox-camp/releases/tag/v0.1.3) `7973081`。安装器、主程序、卸载器均通过 Authenticode、预期证书和时间戳检查。实际载荷 72 个文件、内置 Node v24.24.0 和 4 个原生库与签名来源清单一致；未重装用户应用。
- [x] **W2 · 服务升级与恢复** 两次正式构建的内部 CLI 归档已核对来源及载荷摘要。在独立前缀和临时状态目录运行[单包和双包演练](../test/verify-cli-package.mjs)，`5ca10cf`（0.1.2）→ `7973081`（0.1.3），验证失败恢复、正常升级、显式回退、卸载保留数据。不是 App 覆盖升级。
- [x] **W3.1 · 窗口与跨入口任务** 2026-12-25，用 `v0.1.3` 的已安装 CLI 和正式 App 运行资源副本，分别由 CLI、App 侧代码提供 Server。[独立 WebView2 驱动](../test/verify-desktop.mjs)核对 125% 缩放、还原、重连、同一任务进度、一次模拟启动和退出后继续查询。CLI 先行时各取 20 个热态样本：菜单到可交互 P95 **68.3 ms**、窗口还原 P95 **190.1 ms**，均在建议值内。使用测试壳，不是重新安装 NSIS。
- [ ] **W3 · 桌面交互（M3.4）** 待人工：系统输入法选词与取消、托盘键盘操作、跨屏缩放与贴靠、读屏朗读、通知实际展示与返回。设置页和工作台的自动化证据见 M3.4a–g。
- [x] **W4.1 · 目录与只读检测** 2026-12-25，正式探测器列出六项，检出五项，Claude Desktop 未检出。探测后临时个人列表仍为空，`client-hub.json` 的实际 DACL 仅授权当前用户与 SYSTEM。逐个来源和版本见下表。
- [x] **W4.2 · 官方制品** 2026-12-26，Windows x64 [隔离核验](../test/verify-client-artifacts.mjs)：Codex CLI `0.179.0` 的 SHA-256 与固定值及 GitHub 发行资产一致；`agy 1.6.4` 通过官方 SHA-512、Google 签名和临时目录复检。VS Code `1.151.1`、Antigravity App `2.42.0` 的安装器均通过固定 SHA-256 与发布者验签。另核对 Claude Desktop `20.3155.1` 引导程序，`Anthropic, PBC` 签名及时间戳有效。未执行安装器或下载的 CLI，未改动 W4.1 的本机安装。
- [x] **W4.3 · Codex CLI 完整包** 2026-12-26，Windows x64 临时用户目录。同一个已验签的 `0.179.0`，仅保留 `codex.exe` 时 `app-server daemon start` 报 `this CLI has no complete local package`；使用[完整包](https://github.com/openai/codex/releases/tag/rust-v0.179.0)后启动、版本查询和停止成功。正式安装器在临时目录核对摘要、三个程序的 OpenAI 签名及包入口。旧单文件探测到 `--no-daemon`，完整包不追加。未替换日常安装或发起推理。
- [x] **W4.4 · Antigravity CLI 非 Gemini 模型** 2026-12-26，Windows x64 用 Google 清单校验 SHA-512 和签名的 `agy 1.6.4`，隔离目录下 `--no-server models` 显示 `agnes/demo/agnes-3.0-flash`。指定该完整 ID 后，Camp 的回环 HTTPS 入口收到一次含 15 个工具的流式 Chat 请求，模拟上游收到 `agnes`、`demo` 和原始 `agnes-3.0-flash`，CLI 输出合成回复。不是 Agnes 线上推理或 App 验收。
- [x] **W4.5 · Claude Windows 制品与检测** 2026-12-26，在 Windows x64 核验 [Claude Setup 与 MSIX](https://support.claude.com/en/articles/12622703-deploy-claude-desktop-for-windows) 的 x64、ARM64 `20.3155.1` 下载地址、摘要及 Anthropic 签名。x64 MSIX 内部 `app\Claude.exe` 签名及版本有效，在模拟 Appx 注册下识别 `Claude_pzs8sxrjxfjjc!Claude` 并拒绝错误包族。未执行安装器或注册包，ARM64 不作设备验收。
- [x] **W4.5a · Claude Setup 下载计划纠正** 2026-12-27，Windows x64。W4.5 的预下载样本没有验证实际计划 URL。修复前计划下载 `Claude-*.exe`（284,246,176 字节），配对的却是 `ClaudeSetup-*.exe`（8,228,000 字节）的摘要，复现 `CLIENT_CHECKSUM_FAILED`。修复后直接通过[制品驱动](../test/verify-client-artifacts.mjs)从计划 URL 下载，摘要与 Anthropic 发布者验签通过。x64、ARM64 均与[官网](https://claude.com/download)各自的 `setup` 重定向和文件摘要一致，旧包仍被拒绝。没有运行安装器；ARM64 仅作制品证据。
- [ ] **W4 · 原生客户端** 按[六客户端实机验收](#六客户端实机验收)的 Windows x64 列在获准的独立测试账户中验证接入、交互就绪及失败恢复。单独记录需本人操作的登录、密钥和原生调用。
- [x] **W5.1 · 本地隔离混装** Windows x64 使用独立应用标识、未签名的 Release 模式候选和同一份 CLI 归档。[双顺序演练](../test/verify-desktop-package.mjs)分别验证 CLI 先装和 App 先部署，工作台可用、跟踪同一任务、移除一方后另一方仍可用、原网关身份不变。未注册系统安装项，不是 NSIS 或正式 App 覆盖升级。
- [x] **W5.2 · Windows 一键安装（未发布）** 2026-12-26，Windows x64 未签名 NSIS 封装成功。[隔离驱动](../test/verify-windows-installer.mjs)核对首次安装、同版重装、升级和更新器重开：只显示进度，无向导按钮；替身应用只启动一次，更新参数保留。另验证 `/S`、`/P`、显式 `/R` 和拒绝降级。[封装回归](../test/release.test.mjs)检查签名工程中的钩子和图标。未修改真实安装或系统登记。
- [ ] **W5 · App 生命周期与覆盖升级（M4.5、M4.5d）** 待一次性 Windows x64 环境。按[共同通过标准](#生命周期与更新共同通过标准)验证签名 NSIS、覆盖升级、重开、回退和卸载；另实测双击全新安装、同版重装以及托盘仍在运行时覆盖，确认不需点击且只重开一次。不替换本机日常应用。W5.2 和 M4.5d.5 的隔离验证不替代签名升级。
- [ ] **M4.4c.9 · 全新 Windows 恢复** 待条件：干净的 Windows x64 主机或一次性系统环境。当前未找到 Windows Sandbox、`wsb` 或 `Get-VM` 入口。按[恢复入口](release-and-updates.md#新电脑恢复发布环境)在无旧机文件和登录缓存的环境恢复发版工具，核实不重建密钥、不触发发布。已有开发机的模拟安装不作通过依据。

### macOS ARM64 · 本机

2026-12-26，macOS 27.3（26C62），Apple Silicon。正式版为 [v0.1.5](https://github.com/Yanhu007/rockfox-camp/releases/tag/v0.1.5) `faa1f64`。开发版 `77ca633` 的沉浸式标题栏和 DMG 布局未随该版交付。测试使用临时用户目录、模拟供应商和独立端口；真实授权由用户本人完成，未发起真实推理。

- [x] **M0.5 · 基线** 已装 App 与原端口上的服务均为 `faa1f64`。App 和内置独立 Node `v24.24.0` 均为 ARM64，签名团队一致；Node 摘要及 72 个公共文件的合并摘要与发布记录一致。无外部 Node 时 `doctor` 可运行，未加载 M365 Broker。[WKWebView 驱动](../apps/desktop/examples/webview.rs)验证菜单栏、单实例、设置与工作台，另核对 M365 仅限 Windows 的提示和禁用入口。用户确认正式版 GitHub 授权只打开一次系统验证页，完成后自动刷新且目标账户正确。保留 Tauri、WKWebView 与内置 Node 选型，无需另建桌面前端或 macOS Broker；余下工作按以下场景验收。
- [x] **N4-macOS.1 · 登录启动链** [原生登录启动验收](../test/startup.test.mjs)核对临时用户 plist 的 `0600` 权限、`plutil` 回读、旧定义与过期操作拒绝。经授权，以随机标签在当前图形会话加载临时副本，`RunAtLoad` 只运行一次，固定启动器收到正确状态目录且无额外参数，正常退出后卸载并确认无残留。未注销用户。
- [x] **N4-macOS.2 · 混装与回退** `0.1.3`、`0.1.4`、`0.1.5` 标签重建的 CLI 归档和公共载荷摘要均匹配各自正式清单。`0.1.5` 及开发版各用独立标识、未签名 Release App 和隔离 CLI [双顺序混装](../test/verify-desktop-package.mjs)：共享实例、跟踪同一任务、退出后查询、`0.1.4` 服务升级与回退、移除来源后保留身份及实例。未替换日常安装。
- [x] **N4-macOS.3 · 本机服务与登录项切换** 2026-12-27，确认旧 `rockfox-ms-llm-gateway` 的 `cli.mjs serve` 在上次仅卸载当前会话任务后再次占用 `18189`。它不是受管旧版，未走自动交接。经用户授权，核实旧服务空闲并正常停止，通过已安装的 `0.1.5` 登记并加载 `com.rockfox.camp.server`。`plutil` 回读、权限 `0600`、受管开关和进程身份一致，`faa1f64` 在原端口仅有一个监听实例。系统回读旧登录项 `com.kosmos.copilot-llm-proxy` 为 `disabled`，保留原文件和数据，未改变菜单栏自启。
- [ ] **N4-macOS** 待下一次正常登录确认新版自动加载、旧版不再抢占端口；另验工作台触发的系统确认弹窗、取消不写入及 Finder 打开正确目录。本次 CLI 确认与当前会话加载不替代这些操作。
- [x] **A3.1 · 窗口与响应** [原生取样](ci-and-release.md#原生窗口响应取样)分别取 20 个热态样本，菜单到页面可交互 / 隐藏窗口还原 P95：`0.1.5` 同源调试驱动 **35.0 / 71.7 ms**，开发版 **36.8 / 73.5 ms**，均在 100 / 500 ms 建议值内。核对最小化、125% 缩放、关闭隐藏、重连与单次模拟会话。设置页在 Chromium 和 WebKit 通过焦点与恢复检查，WebKit 按实际键盘偏好使用 Option+Tab。
- [ ] **A3 · 桌面交互（M3.4）** 待实测系统输入法选词与取消、菜单栏键盘操作、跨屏缩放与贴靠、VoiceOver、通知实际展示与返回。开发版标题栏另见 M3.4g-macOS。
- [x] **A4.1 · 目录与只读检测** [正式探测器](../clientRegistry.mjs)在临时主目录列出六项，四个系统级应用已核对标识、签名团队和版本。未扫描日常用户的安装或扩展目录；检测后个人列表仍为空，`client-hub.json` 权限 `0600`。逐项结果见下表。
- [x] **A4.2 · 官方制品** 经授权用 `0.1.5` [制品驱动](../test/verify-client-artifacts.mjs)完成六项临时下载、校验和复检。四个桌面包核对固定 SHA-256、签名、Gatekeeper 和版本；Codex CLI `0.179.0` 核对官方归档 SHA-256，`agy 1.6.4` 核对官方 SHA-512 和 Google 签名。未启动下载的客户端。
- [ ] **A4 · 客户端** 在独立测试账户按[六客户端实机验收](#六客户端实机验收)完成接入、交互就绪、可归属的原生终态与失败恢复。制品核验与正在运行的进程均不能证明已接入。
- [x] **A5.1 · 安装身份与布局** 正式 DMG 摘要、签名、公证票据及 Gatekeeper 通过；从只读挂载卷复制的 App 与日常安装的主程序、Node 字节一致，应用及父目录可写。`0.1.5` 有 Applications 链接，缺少箭头背景及 `.DS_Store`。开发版独立测试包已通过[布局检查](../scripts/macos-dmg.py)，未冒充正式包。
- [x] **A5.2 · 签名副本覆盖** [离线演练](ci-and-release.md#桌面应用更新验收)使用代次 `51933326292` 的签名指针和正式更新包，实际 Tauri 更新器分别覆盖 `0.1.3`、`0.1.4` 的临时签名副本至 `0.1.5`。损坏包被拒绝且旧载荷不变；覆盖后通过深度验签、Gatekeeper、应用与服务版本、源码和逐文件摘要检查。两份输入和日常安装的主程序摘要均未改变。使用模拟应用上下文，不含自动重开。
- [x] **A5.3 · 服务交接** [独立进程](../test/verify-legacy-update.mjs)验证 `0.1.3` → `0.1.5` 旧进程退出、激活失败恢复、原端口交接和状态隔离；[同目录演练](../test/verify-cli-package.mjs)验证 `0.1.4` → `0.1.5` 升级、回退、修复与卸载后的数据保留。登录登记为替身。
- [ ] **A5 · App 生命周期与覆盖升级（M4.5、M4.5d）** 按[共同通过标准](#生命周期与更新共同通过标准)在一次性环境串联签名安装、双顺序混装、应用内更新、重开验签、LaunchAgent 交接、异常恢复和卸载；核对 Finder 仅显示左侧 Rockfox Camp、右侧 Applications 和中间的右箭头。从 `0.1.5` 发起的正式升级待更高签名版本。

### 暂缓的真机组合

| 系统与架构 | 状态 | 恢复条件与范围 |
|---|---|---|
| Windows ARM64 | Hold · 无对应设备 | 有真机后复用 Windows 的安装、桌面、六客户端、升级与恢复场景，单独核对 ARM64 依赖。 |
| macOS x64（Intel） | Hold · 无对应设备 | 有真机后复用 macOS 的基线、桌面、六客户端与升级场景，复测历史菜单时延。 |

### 六客户端实机验收

每格分别记录发现、探测、接入、运行和失败恢复。安装身份、受管配置、进程或会话就绪、可归属的原生推理终态分开判定。只读核查不改配置、不重启；真实登录、替换已有配置、重启及推理需另外授权。共用隔离场景见 M3.5a，不在此表标记为实机通过。

| 客户端 | Windows x64 · 本机 | macOS ARM64 | Windows ARM64 | macOS x64 |
|---|---|---|---|---|
| ChatGPT / Codex | Store `26.1218.6710.0`，签名、注册和运行中状态已确认；本版接入、聚焦、正常重启与恢复待验 | 系统版 `26.1218.51550` 运行中；隔离制品 `26.1215.41732`。接入、聚焦、确认重启和恢复待验 | Hold | Hold |
| Codex CLI | 已验签的 `0.131.0` 副本通过版本探测；独立新会话与恢复待验 | 隔离制品 `0.179.0` 已复检；临时用户未预装。接入、新会话和恢复待验 | Hold | Hold |
| Claude Desktop | 2026-12-27 已检出官方签名的 `20.3155.1` MSIX。普通版和 `Claude-3p` 均在托盘，注册入口唤回原第三方进程并显示自定义网关欢迎页。新版探测器只读核对同一进程。已通过兼容映射跑通 `agnes-3.0-flash · Sonnet` 首轮对话与 Thinking；健康探测 1-token 修复后的复检、多轮工具、重启与恢复待验 | 系统版 `20.3155.1` 运行中；隔离制品 `19.39161.4`。接入、聚焦、确认重启和恢复待验 | Hold | Hold |
| VS Code Copilot | 微软签名用户版 `1.151.0`、系统版 `1.143.1` 分别检出内置 `GitHub.copilot-chat` `0.79.0`、`0.71.0`，未将共存的 `1.151.1` 目录当作活动版本。扩展启用、原生建组、密钥、接入与恢复待验 | 系统版 `1.151.1` 运行中，检出内置 `GitHub.copilot-chat 0.79.0`；同版制品通过。扩展启用、原生建组、密钥、接入和恢复待验 | Hold | Hold |
| Google Antigravity App | Google 签名 `2.43.1`，检测时未运行；接入、启动与恢复待验 | 系统版 `2.42.0` 检测时未运行，同版制品通过。接入、启动和恢复待验 | Hold | Hold |
| Google Antigravity CLI | Google 签名的 `agy 1.6.1` 副本通过探测，`--version` 和 `--help` 核实版本与 `--no-server`；新会话与恢复待验 | `agy 1.6.4` 隔离制品已复检；临时用户未预装。接入、新会话和恢复待验 | Hold | Hold |

历史制品证据：macOS ARM64 曾在临时目录核对 ChatGPT `26.1215.41732`、Claude `19.39161.4`、VS Code `1.151.1`、Antigravity App `2.42.0`、`agy 1.6.1`。不含 Codex CLI，不代替 A4。

### 生命周期与更新共同通过标准

**M4.5**：在各自的测试环境完成全新安装、CLI 与 App 两种安装顺序、共享实例、显式切换与兼容回退、依次卸载和数据保留。**M4.5d**：验证自动发现、手动检查、通知、推迟、下载、确认安装和重开核对。覆盖非正式版、错误签名、断网、损坏缓存、暂停或撤回、安装失败。结果只记在 W5、A5 和对应的 Hold 项，不能用 CLI 归档升级代替。

`v0.1.3` → `v0.1.4` 是[目录切换](camp-naming.md)的历史基线：旧进程可能仍占端口。分别验证旧更新器升到 `v0.1.5` 时在重开后补做交接，以及从 `v0.1.5` 升级时一次确认、先停旧服务再安装。核对旧进程退出、端口释放、原端口上只有新版、再次登录不复发；原本已停的服务仍停。忙时、未知占用和身份变化不强停；失败区分已恢复与需人工恢复。跨目录只转移已开启的登录自启，原数据不导入；同目录保留状态和兼容回退。

### 共用工程与发布

- [x] **GLM · API Key 接入** Windows x64 隔离环境：[账户与网关](../test/providerAccounts.test.mjs)用模拟上游核对密钥隔离、精确路由、Responses、Messages、Chat Completions 与流式终态；[CLI](../test/camp-cli.test.mjs)核对确认和脱敏，[工作台](../test/browser.mjs)在 Chromium、WebKit 核对仅填 API Key、错误重试、更新与移除。不是原生客户端或真实上游验收。
- [x] **GLM.1 · 仅智谱账户的统一接入** Windows x64 隔离开发版未提供 `gh`，保留原账户重启后统一目录完整，Codex 默认预览列出 3 个 Responses 模型。[双引擎回归](../test/browser.mjs)覆盖从粘贴密钥到「确认接入」；[目录回归](../test/providerAccounts.test.mjs)确认有已保存的 GitHub 默认账户、分类或缓存记录时，发现失败仍阻止写入。未发送真实推理请求。
- [ ] **GLM · 实机验收** 待获准的智谱密钥和独立环境。Windows x64、macOS ARM64 分别验证 Codex、Claude Code 和其他指定工具的实际调用与计费归属。Windows ARM64、macOS x64 无设备时为 Hold。
- [x] **Dev · 服务隔离与客户端切换** [双实例回归](../test/camp-server.test.mjs)在临时用户目录以模拟供应商和凭据库核对独立密钥、会话和重启复用端口，拒绝旧 GitHub 登录与系统启动项变更。共享 Codex、VS Code 文件，未确认不写；正式版 → Dev → 正式版分别确认切换，退出 Dev 不回写。[浏览器回归](../test/browser.mjs)覆盖开发标识、模型页接入、客户端配置预览、覆盖确认和 VS Code 原生密钥提示。六客户端接入和运行使用模拟安装器和启动器，不代表真实模型兼容或原生客户端验收。原生并行验证见 Windows x64；macOS ARM64、macOS x64 和 Windows ARM64 当前无对应设备，Hold。
- [x] **Agnes · 共用接入** 2026-12-26，Windows x64 隔离环境：[账户与网关](../test/providerAccounts.test.mjs)验证系统凭据库替身、重启复用、更新失败保留原密钥、并发刷新、精确和统一路由，覆盖 Chat、Responses、Messages、图像生成及 SystemOne。[CLI](../test/camp-cli.test.mjs)验证管道输入与输出脱敏；[控制台](../test/browser.mjs)在 Chromium 和 WebKit 的 1280 / 390 视口验证添加、失败重试、更新与删除。独立 CLI 包可加载 Windows 原生凭据组件。未使用真实密钥或推理服务。
- [x] **Agnes · Codex 协议适配** 2026-12-26，Windows x64：[隔离网关](../test/responsesChat.test.mjs)覆盖指定凭据和路由、分组工具、并行参数交错、多轮回填、截断、搜索策略和脱敏。源码及解包后的 CLI 共享载荷通过[双引擎诊断检查](../test/browser.mjs)（Chromium / WebKit，1280 / 390）。桌面内置 `codex-cli 0.180.0-alpha.5.1` 在临时目录连接本地模拟上游，收到分组只读工具 `goals.get_goal`，第二轮工具名和调用 ID 匹配，客户端收到最终文本。未接入真实 Agnes，不作桌面 App 对话验收。
- [x] **Agnes · Codex 重连回归** 2026-12-26，Windows x64，桌面内置 CLI 连隔离模拟上游：在 `stop` 后附带空增量的用量包，修复前复现首次请求加 5 次重连，修复后一次请求正常完成。输出文字后上游返回错误或继续发送正文时只请求一次，明确报未完成。[回归用例](../test/responsesChat.test.mjs)核对计量、结束标记、异常和无工具误执行。此前实机日志没有原始尾包，不以模拟样本推定实际返回格式。
- [x] **Agnes · Dev 手动对话** 2026-12-26，Windows x64，用户在 Codex 中确认 `agnes-3.0-flash` 只回复一次并正常结束。22:06–22:10（UTC+8）Dev 脱敏记录中 21 个 Codex 请求均成功，5 个 `stop`、16 个 `tool_calls`，均在结束原因后收到空增量用量包及 `[DONE]`。统计按请求而非对话计，专用凭据不能区分桌面版和 CLI。
- [x] **Agnes · Codex 浏览器完成标记** 2026-12-26，Windows x64，[模拟上游](../test/responsesChat.test.mjs)覆盖 JSON 和跨分片 SSE，区分开头状态行与代码、引用、正文；桌面内置 CLI 接收一条 `commentary` 和一条 `final_answer`，最终答复文件仅含正文，全程一次请求。未替代桌面客户端实际浏览器任务验收。
- [x] **Agnes · 跨品牌接入** 2026-12-26，Windows x64：[六客户端隔离矩阵](../test/camp-server.test.mjs)模拟 Windows x64、macOS ARM64 的目录、检测、接入、首次启动失败和无重装恢复。[双引擎](../test/browser.mjs)核对窄屏 Dev 中 Antigravity 两入口与 Claude Setup 模拟安装接续配置。[网关回归](../test/providerAccounts.test.mjs)核对真实 ID、同名双账户、显式能力拒绝、Claude SDK 查询和 Messages 路由。另核对 Codex CLI 六个官方完整归档的 SHA-256 与必要文件，非本机架构仅作制品证据。
- [x] **Agnes · Claude 启动检查与窗口识别** 2026-12-27，Windows x64。`16:46` 两次 Claude 启动检查均对 `agnes-2.5-pro-theta` 返回上游 403；同一账户此前 `agnes-3.0-flash` 的 Messages 曾成功。备份并仅交换前两项，不代发推理。[配置回归](../test/auth-state-clients.test.mjs)覆盖同账户首项选择和显式禁用；[管理回归](../test/admin.test.mjs)覆盖密钥原生保护、导出不匹配和过期授权；[平台回归](../test/clientApps.test.mjs)模拟双进程、隐藏窗口和身份变化。[双引擎](../test/browser.mjs)确认「打开」与「更多 → 重启」分开，取消不重启。
- [ ] **Agnes · 原生验收** Windows x64 其余项目待授权；macOS ARM64、Windows ARM64、macOS x64 无对应设备，Hold。逐平台验证系统凭据保存与重启读取、更新与移除、授权目录；实际推理另需授权，分别核对 Codex 桌面版和 CLI 的多轮工具调用、流式结束与用量、Antigravity App 和 CLI 的真实模型选择与回复，以及 Claude Desktop 的安装、显式模型列表与 Messages 会话。模拟凭据库不作为原生验收。
- [ ] **M4.3 · 再分发审查** 核实 Node 和厂商原生库的分发条款及随附声明，特别是 `@azure/msal-node-runtime`。复核 M4.3b 的 5 个 MPL-2.0 组件的源码提供方式和 3 个组合许可，补齐所需声明并留存批准证据。清单对账不等于放行。
- [ ] **M4.4c.14 · 云签名恢复** 单次授权、超时续跑、签后实装见 M4.4c.14a–e。待获准的签名批次中验证发起机关机后换机授权和持证人真实拒绝；不在日常回归中发起授权。
- [ ] **M4.4 · 发布放行与撤回推荐** 中断续跑及暂停保护见 M4.4e。还须完成 M4.3，验收更高代次的签名暂停指针、回读、撤回 GitHub Latest 推荐与授权恢复。保留原件；不得用生产撤回来测试。
- [ ] **M4.4d · CLI 独立发行与更新** 按决定暂缓。恢复后核实 npm 所有权、首发授权、OIDC、`latest` 和 CLI 独立更新；不阻塞 App，不因本清单自动发版。
- [ ] **M4.6a · Windows 实装前移与签完直发** [方案与基线](release-performance.md#分阶段实施)。Windows 双架构实装、升级、回滚验收与原生依赖清单采集前移至签名前构建作业，纳入来源证明；`sign-windows` 批签并逐件 SignTool 验签后直接生成最终收据和清单进入 `assemble`、GitHub Release 与 CDN，移除 `verify-windows` 作业。[回归测试](../test/release.test.mjs)已覆盖清单绑定、篡改拒绝及签名后收据/清单生成。待下一次获准的正式发布在 x64、ARM64 托管机验证签前实装、签后直发及实际耗时节省。
- [ ] **M4.6b · Rust 构建提速** 在四种架构记录冷构建、热缓存和仅改 JS/版本的实测，独立记录 macOS Intel 运行器对照。验证官方缓存隔离、可信来源、锁变更失效与冷构建退路后才接入正式发布。
- [ ] **M4.6c · 签名器可信复用** 在独立演练中核对构建证明、固定摘要、工具链和锁更新时的失效；生产仍保持一次人工授权和六个签名位置，签名凭据不进制品或缓存。
- [ ] **M4.6d · CLI 与 CDN 提速** 对 CLI 分阶段计时，只合并已证实可移植的检查。CDN 保留不可变文件、逐件回读、条件指针切换和逐键清理；用隔离对照记录两项净节省。

### 远程网关与密钥门户

[分期方案与接入流程](remote-gateway.md)。仅规划，尚未启用。此计划不授权开放端口、配置真实身份服务或共享上游账户。

**一期 · 服务器本机生成并获取密钥，客户端手动配置。** 不依赖用户登录、审批、远程门户或设备配对。密钥从服务器到客户端的安全传递方式不在一期设计、实现和验收范围内。

- [x] **RG0 · 分离入口与推理核心** 2026-12-31，macOS ARM64 隔离环境：抽离 [server.mjs](../server.mjs) 共享推理执行核心与审计写入，新增独立 [remote-listener.mjs](../packages/server/remote-listener.mjs)。[远程网关回归](../test/remote-gateway.test.mjs)与全量 `npm test` 验证默认仅本机、候选激活前不启动远程监听、本机默认地址与原生 JSON / SSE 行为不变。
- [x] **RG1.1 · 远程推理入口** 2026-12-31，macOS ARM64 隔离环境：[remote-listener.mjs](../packages/server/remote-listener.mjs) 实现严格 `/v1/*` 白名单、同机反代 Host 校验、原生 HTTPS 监听、TLS 异常与端口冲突故障隔离。[远程网关回归](../test/remote-gateway.test.mjs)验证 `/keys/`、`/admin`、`/internal`、`/health`、直达供应商路径与跨站 Origin 均被拒绝，本机 `proxy.key` 与客户端派生密钥不可用于远程入口。
- [x] **RG1.2 · 服务器本机密钥管理** 2026-12-31，macOS ARM64 隔离环境：新增 [remote-access.mjs](../packages/server/remote-access.mjs) 与 [CLI remote 命令族](../apps/cli/remote.mjs)，接入 [操作契约](../packages/contracts/operations.mjs) 和 [admin.mjs](../admin.mjs)。[回归测试](../test/remote-gateway.test.mjs)与 [管理契约](../test/admin.test.mjs)验证仅本机私有控制通道可生成/轮换并一次性返回明文密钥，HTTP Portal 拒绝签发（`403 REMOTE_KEY_LOCAL_CONTROL_ONLY`），状态文件、接口与日志均无明文，支持轮换、撤销与重启不复活。
- [x] **RG1.3 · 客户端手动接入** 2026-12-31，macOS ARM64 隔离环境：[远程网关回归](../test/remote-gateway.test.mjs)验证外部兼容客户端仅凭 HTTPS 地址、远程专用密钥和公开模型 ID 完成目录查询与三类推理（Chat / Responses / Messages），无需安装 Camp 或配置登录；轮换后旧密钥失效、新密钥可用。[系统信息页](../admin/app.js)在 Chromium / WebKit 1280 & 390 视口通过快速回归。
- [x] **RG1.4 · 模型与用量隔离** 2026-12-31，macOS ARM64 隔离环境：新增 [remote-limits.mjs](../packages/server/remote-limits.mjs) 并更新 [usage.mjs](../usage.mjs) 与 [admin.mjs](../admin.mjs)。[远程网关回归](../test/remote-gateway.test.mjs)验证分页目录与单模型查询隐藏内部账户、目标失效不回退、按 `remoteKeyId` 独立统计不污染本机客户端指标、单密钥频控与持久化周期额度在轮换和重启后不重置、远程满载保留本机容量、撤销即时中止在途 SSE 流。
- [ ] **RG1.5 · 一期交付** 隔离自动化已覆盖原生 HTTPS、TLS 故障与端口冲突隔离及重启状态保留；仍待两台真实设备（跨局域网/公网）串联本机生成密钥、客户端手动配置、外部可达性分层与真实上游许可确认。

| 真机证据（记录两端系统、架构、版本和网络环境） | Windows x64 | macOS ARM64 | Windows ARM64 | macOS x64 |
|---|---|---|---|---|
| RG1.5 服务器本机生成、轮换与撤销 | 待验 | 待验 | Hold · 缺设备 | Hold · 缺设备 |
| RG1.5 客户端手动接入与恢复 | 待验 | 待验 | Hold · 缺设备 | Hold · 缺设备 |

**RG2 · 二期愿景：Hold，暂不排期。** 以下能力不作为一期交付条件，恢复前另行评审。

| 编号 | 暂缓范围 |
|---|---|
| RG2.1 多账户与多用户 | Rockfox 统一第三方登录或自托管 OIDC、身份隔离、预授权与审批、用户级权限和额度 |
| RG2.2 远程密钥门户 | 登录后自助创建、轮换、撤销本人密钥，查看本人用量；与服务器本机管理后台隔离 |
| RG2.3 Camp 互联 | 浏览器确认设备、专用凭据一次兑换与凭据库存取、失败恢复和跨设备撤销；按[六客户端矩阵](#六客户端实机验收)分别验收 |

**部署扩展（非一期前提）：** 原生 HTTPS、证书更新、指定接口、无图形界面的本机 CLI 管理与网络诊断独立评估，不依赖远程门户。

### 产品遥测

[Rockfox 多产品遥测方案](telemetry.md)。仅规划一期，尚未启用。T1.1 确定契约后，T1.2 和 T1.3 可独立实施，两者完成后再联调报表和发行包。此计划不授权部署或采集真实用户数据。

- [ ] **T1.1 · 产品与数据契约** 注册 `camp`，将 App 和 CLI 映射为同一产品。用仅限测试的第二产品验证同名版本、相同报告编号互不影响；拒绝缺失、未知、停用的产品及白名单外字段。核对发行地区的基础统计告知与关闭要求。
- [ ] **T1.2 · Cloudflare 接收与汇总** 在隔离环境验证 Worker 校验、D1 回执和计数的原子提交。并发重复、提交后丢响应、写入中断、跨日补发及过期清理均不重计或串产品；核实没有原始报告、IP 或长期标识进入日志和报表。
- [ ] **T1.3 · Camp 共享计数与控制** App、CLI 和工作台复用同一份状态，正式版默认开启、无授权弹窗、可关闭。覆盖新装与存量升级、同日多入口、自动启动不计、关闭清队列、重开不回填、离线和回退。开发、CI、候选验证不访问生产；仅有模型调用时不生成报告。
- [ ] **T1.4 · 报表与成本** 用跨月、跨周及第 1、7、30 日合成样本对账新增、留存、系统、架构、入口、版本与升级率。验证读权限、导出、缓存及停用均按产品隔离。实测请求、CPU、行读写和回执占用，核对账户共享额度和告警。
- [ ] **T1.5 · 发行验收** 在独立用户目录和模拟接收端验证双顺序混装只计一次、设置跨入口生效、断网和额度耗尽不阻塞产品；演练单产品暂停与恢复。模拟、托管和真机证据分开记录，正式启用另行确认。

| T1.5 真机 | Windows x64 | macOS ARM64 | Windows ARM64 | macOS x64 |
|---|---|---|---|---|
| 平台归属、去重、关闭及故障隔离 | 待验 | 待验 | Hold · 缺设备 | Hold · 缺设备 |

**T2 · 业务遥测：Hold，不排期。** 仅在后续明确需要时重新评审 Provider、Client、搭配、请求及 Token 统计。按产品独立、默认关闭、用户明确同意后才采集；一期不预采、不缓存、不回填。

### 统一协议适配层

[方案与边界](product-plan.md#统一协议适配层)。各阶段共用一个 Camp Server，不依赖独立代理应用。

- [x] **P1 · 统一分派与原生回归** 2026-12-27，Windows x64：拆分 [dispatcher.mjs](../packages/protocols/dispatcher.mjs) 与共享 [chatCompletion.mjs](../packages/protocols/chatCompletion.mjs) / [chatTools.mjs](../packages/protocols/chatTools.mjs)，从 `server.mjs` 分离协议决策。`test/responsesChat.test.mjs`、`test/claudeCompatibility.test.mjs`、`test/server.test.mjs`、`test/providerAccounts.test.mjs` 全部通过，原生路径和 Codex → Agnes / M365 例外无回归。
- [x] **P2 · Messages 与 Chat Completions** 2026-12-27，Windows x64：实现 [messagesToChat.mjs](../packages/protocols/messagesToChat.mjs) 与 [chatToMessages.mjs](../packages/protocols/chatToMessages.mjs)。[回归测试](../test/messagesChat.test.mjs)覆盖 JSON / SSE、系统消息、URL/Base64 图片与 `vision: false` 拒绝、Thinking（`enabled`/`adaptive`/`disabled`/`output_config.effort`/带签名块拒绝）、工具选择、并行与多轮 `tool_result`（含 `is_error`）、缓存扣减用量、截断、损坏帧和不可表示输入；不在网关执行工具、不隐式重试。
- [x] **P3 · Claude Desktop 映射** 2026-12-27，Windows x64：实现 [claude-mapping.mjs](../packages/core/claude-mapping.mjs) 并贯通 `clients.mjs`、`admin.mjs`、Portal（`clientHub.js`、`clients.js`、`models.js`、`app.js`）与 CLI（`cli.mjs`、`apps/cli/clients.mjs`）。验证统一和指定账户路径、独立作用域凭据隔离、三个档位（`camp-claude-sonnet-4-6` / `opus-4-6` / `haiku-4-5`，计为 1 个真实模型）、`toolSearchEnabled: false`、加密密钥连续性、目标模型失效检测、原生 `/v1/models` 不泄漏别名，以及 Chromium / WebKit 双引擎（1280 / 390 + Windows Dev）回归。
- [ ] **P4 · 原生验证** Windows x64：2026-12-27 16:58 两次 Flash 启动探测均为 200，Desktop `20.3155.1` 却移除五个 Agnes ID，内嵌 Claude Code `2.1.358` 无法选出默认模型。新方案须另验菜单、启动、首轮消息、工具回填、取消、用量和回退；实际配置、重启和计费另需授权。macOS ARM64、macOS x64、Windows ARM64 无设备时 Hold。
- [ ] **P5 · 扩展协议对** 根据实际供应商契约补充 Messages ↔ Responses、Gemini Native；逐项核对工具、模态、流式结束和非等价行为，不宣称尚未验证的兼容性。

## 品牌命名切换

- [x] **N1** [命名与切换方案](camp-naming.md)已落盘；状态目录和独立服务载荷共用产品目录定义，改用 `ROCKFOX_CAMP_HOME`，包仅导出 `rockfox-camp`。[路径回归](../test/auth-state-clients.test.mjs)覆盖 Windows、macOS、Linux 和旧变量失效；CLI 候选包已生成。
- [x] **N2** [统一登录启动](../packages/bootstrap/startup.mjs)：Windows 任务 `Rockfox Camp Server`，macOS 标签 `com.rockfox.camp.server`，移除旧安装、迁移与脚本入口。[平台回归](../test/startup.test.mjs)检查用户、参数、状态目录、异常退出策略和未知定义。Windows x64 另用经授权的唯一临时任务验证当前用户登录触发器、禁用、启用、手动执行固定入口和清理；未注销用户会话。
- [x] **N3** [后台服务面板](../admin/app.js)区分当前运行和登录启动，固定目录操作与技术详情分开。[管理契约](../test/admin.test.mjs)验证网页不能声明本机确认、传入路径或重复提交；[双引擎](../test/browser.mjs)在 Windows x64 的 Chromium 和 WebKit 验证 1280 / 390 宽度、开关确认与取消、重新检测、展开和键盘焦点。浏览器用系统替身，不写正式登录项。
- [x] **N4-Windows** [默认目录与旧数据隔离](../test/camp-cli.test.mjs)、[独立服务版本切换、回退和修复](../test/verify-cli-package.mjs)、[CLI 与解包 Release 应用双顺序混装](../test/verify-desktop-package.mjs)在 Windows x64 验证。原生 WebView2 验证恢复、系统菜单、同一实例和跨入口任务。使用临时用户、模拟供应商；不代表签名安装、真实重新登录或上游验收。
- [x] **N4-升级** Windows x64 用 `7dc41f1` 和 `fffaa2b` 两个独立构建的 CLI 归档完成升级、故障回滚和修复。`verify:coexistence -- --upgrade-from` 验证 App 切换服务、CLI 回退和卸载两个来源后保留独立服务。候选 CLI 安装目录通过 Chromium / WebKit；生成了未签名 NSIS 测试包，未覆盖本机安装。

## M0 · 明确边界和基线

- [x] **M0.1** 七页能力、旧命令差距、平台验证与发布条件逐项登记。见下表和[目标命令](product-plan.md#产品体验)。
- [x] **M0.2** 恢复 Windows 环境继承和六客户端目录回归基线。`test/auth-state-clients.test.mjs` 覆盖 `Path`/`PATH` 及凭据过滤；`test/browser.mjs` 在 Chromium、WebKit 的 1280/390 视口和模拟 Windows 场景通过，区分两个 Codex 条目及六个受支持入口。
- [x] **M0.3** [Tauri 原生壳](../apps/desktop/src/lib.rs)在 Windows x64 构建；[WebView2 隔离验收](../test/verify-desktop.mjs)验证服务未启动、协议冲突和重新检测，用内置 Node 复用已核验的 Server 并打开总览和客户端页。命令见[桌面开发版](ci-and-release.md#桌面开发版)。不含真实授权、签名及 macOS 实机结论。
- [x] **M0.4a** Windows x64 的 [CLI](../test/verify-cli-package.mjs) 和[解包的 Release App](../test/verify-desktop-package.mjs)通过独立 Node 核验 MSAL 原生插件。隔离副本移走原生模块后 `doctor` 报不可用，恢复后可加载，不能用 JS 导出存在代替原生加载。未读取账户、请求令牌或登录。
- [x] **M0.4b** Windows x64 [候选 `0e574c5`](https://github.com/Yanhu007/rockfox-camp/commit/0e574c5f58cc1563751373eae995e31a18ce39aa) 真实账户验收。通过 App 内置 Node 和 CLI 发起 [MSAL Broker 登录](../auth.mjs)，新绑定与原账户一致；重建 Server 实例后静默授权成功，在关闭目录缓存的情况下读到完整的 M365 目录。Release App 的 WebView2 成功加载工作台；解包 CLI 和 Edge 工作台分别复用 `gh` 当前个人账户，实时目录的模型 ID 与协议逐项一致，页面显示「已连接」「推理未验证」。使用临时主目录、状态目录和独立端口，未发起推理。
- [x] **M0.4c** Windows 后台认证不弹出终端。[账户管理](../test/providerAccounts.test.mjs)和[认证回归](../test/auth-state-clients.test.mjs)覆盖 `gh` 状态检查、凭据读取、登录、退出及 Broker Worker。Windows x64 实机从脱离终端的父进程启动模拟认证命令，观测到 8 个认证子进程，未出现可见终端窗口。未改变系统授权界面或用户主动新建的 CLI 会话。
- [x] **M0.4** Windows x64 实机验证 WebView2、独立 Node、MSAL Broker 打包与登录（M0.4a/b）及[系统浏览器设备授权](../githubAccounts.mjs)。在同一候选的 Edge 工作台点击 GitHub 个人账户「更新认证」，系统浏览器只启动一次授权流程。CLI 跟踪同一流程至 `complete`，`updatedAccount` 和 `gh` 活动身份均与目标一致，凭据仍由系统凭据库保存。工作台自动刷新成功，CLI 独立读取的模型 ID 和协议与之逐项一致。未发起推理，不代表 Windows ARM64 或企业账户已验收。

### 七页对照基线

以 `f3c8f48` 为起点。下表记录改造前的差距，不随实现进度覆盖原始结论。接口前缀为 `/admin/api`，操作明细以 [admin.mjs](../admin.mjs) 和 [Portal](../admin/app.js) 为准。

| 页面 | 已有管理能力 | 旧 CLI 差距与必须覆盖的验收 |
|---|---|---|
| 总览 | `state`、`health-analysis` | 无等价总览；区分进程就绪、账户健康、最近真实推理，保留建议与样本范围。 |
| 供应商连接 | `providers/accounts`、`default`、`assign`、`login`、`remove` | 仅 `login-github`、`login-m365` 等入口；需列表、指定账户更新、分类、默认值、查询与取消登录、确认移除。 |
| 模型目录 | `models`、`smoke`、前端筛选及比较 | `models` 只读一页，`smoke` 只支持三类；需全目录、过滤与比较、精确账户、七类真实路由的合成测试和请求 ID。 |
| 客户端接入 | `clients/*`、`configure/*`、`antigravity/*` | `configure-codex`、`configure-claude` 等另走写入分支；需统一接入计划、按风险确认、运行、任务、修复、备份恢复、VS Code 和通用接入。 |
| 用量与配额 | `usage`、`usage/history`、`settings`、`clear`、`quota`、`billing/scopes`、`billing` | 缺少查询和历史管理；区分本地使用、长期趋势、上游额度与官方账单，保留未知值。 |
| 请求诊断 | `logs`、前端筛选和摘要 | 缺少筛选、脱敏摘要、精确 ID 查询和轮转缺失提示。 |
| 系统信息 | `state` 中运行时、路径、限制和登录启动状态 | `init`、`serve`、`install-service` 不等于离线诊断、统一服务控制或浏览器入口。 |

## M1 · 一个本机 Server

- [x] **M1.1** `serve` 复用 [startCampServer](../packages/server/runtime.mjs)。[隔离回归](../test/camp-server.test.mjs)验证私有状态、目录刷新、同步排空、审计、幂等关闭和启动失败清理；根包包含新入口。
- [x] **M1.2** [操作契约](../packages/contracts/operations.mjs)登记管理动作、输入和风险。Portal 和 `gateway.invoke` 共用执行与平台校验；[管理测试](../test/admin.test.mjs)覆盖旧路由隔离、未登记调用、同一目录、测试确认及诊断归属。传输层见 M1.3。
- [x] **M1.3** [控制通道](../packages/server/control.mjs)按实际状态目录互斥，限定私有凭据及每次启动的 TLS 身份。[隔离测试](../test/camp-server.test.mjs)覆盖并发、权限、过期描述文件、旧实例身份、版本冲突和启动失败释放；Windows 实测命名管道与 ACL，双平台实机验收另列。
- [x] **M1.4** [服务生命周期](../packages/bootstrap/service.mjs)提供轻量状态、启动复用、绑定实例的停止与同端口重启。[回归](../test/camp-server.test.mjs)覆盖离线只读、忙时拒绝、过期确认和未知监听者。
- [x] **M1.5** 控制通道提交 Codex CLI 接入，Portal 观察 50% 进度及完成结果；[隔离回归](../test/camp-server.test.mjs)验证一次下载、计划过期与重放拒绝、共享资源锁和忙时停止保护。原生 App 演示见 M3.5。
- [x] **M1.6a** [版本化运行目录和固定启动器](deployment.md#独立候选包的运行目录)。Windows [安装包回归](../test/verify-cli-package.mjs)用隔离运行目录和模拟 Server 验证首启失败解除指向、并发只启动一次、卸载后保留 Portal 和启动器、复用原端口与密钥、内容受损时拒绝启动。
- [x] **M1.6b** [受控版本切换](cli.md#切换已托管的服务版本)按实例确认、私有备份、验证后激活。[隔离演练](../test/verify-cli-package.mjs)覆盖忙时拒绝、模拟第二版本、激活失败自动恢复、失效确认与手动回退。[候选测试](../test/camp-server.test.mjs)验证同步预演不改客户端、未激活时不可推理。
- [x] **M1.6c** [候选隔离](../test/camp-server.test.mjs)验证无账户、两页模型、陈旧目录拒绝、损坏列表及中断任务保留。正式激活前，普通 HTTP 和[保留原授权的 HTTPS 入口](../test/antigravity.test.mjs)均不可用，只有内部自检可读，未触发上游推理。
- [x] **M1.6d** [单账户预检](../test/providerAccounts.test.mjs)用 Windows 账户发现逻辑和模拟上游验证：仅 GitHub 可激活，未配置 M365 不报缺失；旧绑定消失或目录失败则拒绝。预检不落盘分类或目录，分页复用临时快照，激活后恢复正常刷新。
- [x] **M1.6e** [Windows Worker](../windows.mjs)改用显式 UTF-8 管道，收到就绪帧后才发送首条请求。x64 已核对私有 ACL、Unicode、失败后进程复用和超时重建。旧包的 ARM64 实装问题单列 M4.5b.2。
- [x] **M1.6f** [Worker 请求确认](../test/auth-state-clients.test.mjs)区分就绪、读入整帧和脚本执行，按 Windows 文本行结尾传输。x64 覆盖混合大小的并发请求和无关输出，不延长超时或重放。
- [x] **M1.6g** [请求分帧](../windows.mjs)解码不再经过 `ConvertFrom-Json`，读入与执行回执均按请求 ID 匹配。x64 实测含冒号、回车换行、引号和中文的独立变量及跨缓冲区输出；ARM64 结论仍以 M4.5b.2 为准。
- [x] **M1.6h** [常驻 Worker 的命令输入隔离](../test/auth-state-clients.test.mjs)：同一隐藏进程内复用 STA 线程，让命令拿到已结束的空输入而不是仍在等待下一帧的宿主管道。Windows x64 已核对本地变量隔离、错误返回和线程复用。
- [x] **M1.6i** [启动握手](../packages/bootstrap/service.mjs)在控制文件已可见但服务仍在发布时，只对本次启动的进程继续轮询 `server.info`，不延长时限或重发升级。[隔离回归](../test/camp-server.test.mjs)复现首次返回 `SERVER_NOT_READY`。Windows x64 的 8 次异步候选启动均成功，期间遇到 4 次提前查询，每次只启动一个实例。
- [x] **M1.6** 历史项：曾支持旧登录项迁移。N2 已移除，现行版本只管理[已核验的 Camp 启动项](deployment.md#设置登录启动)。

## M2 · Rockfox Camp CLI

- [x] **M2.1** [命令手册](cli.md)：`setup`、`start/stop/restart`、`status`、`doctor`、`portal --page`、帮助、版本、非交互、JSON 和退出码。[进程级测试](../test/camp-cli.test.mjs)验证离线无写入、七页地址和确认行为。
- [x] **M2.2** [总览与系统信息](../apps/cli/overview.mjs)：服务、健康、能力、运行限制和登录启动状态。`test/camp-cli.test.mjs` 验证样本不足不报成功，平台能力与服务状态可区分。
- [x] **M2.3** [供应商与账户](../apps/cli/accounts.mjs)：列表、登录、更新、查询/取消、分类、默认和移除。`test/camp-cli.test.mjs` 覆盖进程输出与确认，`test/providerAccounts.test.mjs` 用模拟 Broker 验证更新时拒绝错误身份；不替代 M0.4。
- [x] **M2.4** [模型命令](../apps/cli/models.mjs)共享完整目录查询、过滤和比较规则。CLI 进程测试和 Chromium/WebKit 回归覆盖七种协议、精确目标、显式确认及请求 ID；上游使用模拟响应。
- [x] **M2.5** [客户端与任务命令](../apps/cli/clients.mjs)覆盖目录、成员、检测、运行、计划、进度、取消、恢复和通用接入。`test/camp-cli.test.mjs`、`test/camp-server.test.mjs` 验证共享 Codex 配置、单次会话、任务进度与 VS Code 过期计划拒绝，旧 HTTP 路由和双引擎通过隔离回归。原生会话实机结果另列。
- [x] **M2.6** [用量命令](../apps/cli/usage.mjs)区分本机用量、趋势、额度和账单。CLI 隔离测试验证未知值、授权账户与组织账单分离、历史策略和清空确认。
- [x] **M2.7** [诊断命令](../apps/cli/diagnostics.mjs)复用 Portal 过滤规则；CLI 进程测试覆盖轮转、记录缺失、按 ID 查询和摘要脱敏，管理接口只返回允许的诊断字段。
- [x] **M2.8** `npm run pack:cli` 生成独立 `rockfox-camp-cli` 包，私有根包不变。Windows 已用 `npm run verify:cli` 在隔离全局前缀验证 `rockfox-camp` 单一入口、共享 Server、Portal、六客户端目录和卸载后保留状态。尚未向 npm 发布。
- [x] **M2.9** [管理契约测试](../test/admin.test.mjs)核对七页导航、全部非旧版操作到 CLI 的映射、风险和平台判定来源。逐项对照 Portal 与控制入口的读取结果或拒绝语义；[进程测试](../test/camp-cli.test.mjs)补充实际命令执行。纯界面等价项见[命令手册](cli.md#与管理页的对应关系)。
- [x] **M2.9a** [诊断窗口回归](../test/admin.test.mjs)固定同毫秒跨轮转日志，核对总览载入前后的最新一条和控制通道的最新两条。日志和用量按完整已落盘 ID 集合去重，避免旧记录因窗口较小重新排到末尾。
- [x] **M2.9b** [诊断来源回归](../test/admin.test.mjs)暂停审计写入，按请求 ID 对照内存和落盘后的整条诊断。终态时间与网关来源保持一致，管理操作和客户端请求仍分开标记。
- [x] **M2.9c** [账户路由回归](../test/providerAccounts.test.mjs)使用独立客户端目录，等待网关排空审计后按精确请求 ID 核对供应商和同名账户，不依赖固定延时。
- [x] **M2.9d** [统计范围回归](../test/admin.test.mjs)区分日志总数超限、当前筛选实际漏计的调用和无法解析的记录。[客户端页](../test/browser.mjs)在 Chromium、WebKit 验证近 24 小时未漏计时不误报，刷新后分别显示漏计次数或跳过条数。[CLI](../test/camp-cli.test.mjs)与网关用量页共用提示，兼容旧服务。

## M3 · Rockfox Camp App

- [x] **M3.1** [原生入口](../apps/desktop/src/lib.rs)共用托盘和菜单栏实现，Windows 用彩色 Camp 图标，macOS 用单色模板。不开放网页文件、Shell 或进程权限。[原生测试](../apps/desktop/examples/webview.rs)在 Windows 验证托盘注册、关闭隐藏、重复启动恢复同一页面、退出保留 Server；双平台 CI 已配置，macOS 真机与交互验收见 M0.5、M3.4。
- [x] **M3.1a** 固定桌面构建使用的 [Rust 与 Cargo](../rust-toolchain.toml)。托管构建曾把运行资源复制到额外的 `build/` 层级；验收从可执行文件旁的 `runtime/` 加载，不回退到源码或构建暂存目录。
- [x] **M3.2** [系统菜单](../apps/desktop/src/menu.rs)使用[个人列表摘要](cli.md#客户端和任务)，提供客户端快捷操作、任务定位、账户异常入口、页面导航、系统浏览器、通知和离线恢复。Windows [原生驱动](../test/verify-desktop.mjs)核对 50% 进度、单次会话、通知事件和重连；重启确认在双引擎验证。系统通知展示及真实授权另验。
- [x] **M3.3** [桌面设置](deployment.md#桌面设置)分别控制服务与菜单自启，内置 Node 可独立运行，提供 GitHub CLI 安装复检和服务副本修复。Windows [双顺序演练](../test/verify-desktop-package.mjs)在隔离 PATH 中验证卸载后另一入口仍可用；[CLI 回归](../test/verify-cli-package.mjs)验证受损副本重建、原文件保留且服务保持停止。登录开关使用替代接口，不代表已更改个人系统设置。
- [x] **M3.4a** [原生窗口自动取样](ci-and-release.md#原生窗口响应取样)：Windows x64 WebView2 本地调试驱动各 20 个热态样本，菜单命令至目标页 P95 为 43.6 ms，隐藏窗口还原 P95 为 36.3 ms。按页面可交互和动画帧计时，不是接口耗时，不含点击托盘弹出菜单或冷启动。
- [x] **M3.4b** [组合输入回归](../test/browser.mjs)覆盖选词期间方向键、Enter 和 Esc 不误选、不退出，提交后只查一次；异步诊断响应不替换输入中的文本框。Chromium 用 CDP 驱动组合输入，WebKit 用合成事件；不替代 Windows 或 macOS 系统输入法人工验收。
- [x] **M3.4b.1** 添加客户端时立即聚焦搜索框，返回目录时还原所选项。[焦点回归](../test/browser.mjs)验证快速切换到其他控件不会被下一帧抢回，键盘测试从实际自动焦点开始。
- [x] **M3.4c** 工作台抽屉的 Tab 和 Shift+Tab 在对话框内循环，不进入遮罩。[桌面设置](../apps/desktop/ui/settings.js)关联开关及操作影响说明，确认时先聚焦取消，Esc 取消不写入，操作后恢复焦点。Windows 上用 Chromium 和 WebKit 演练，使用替代系统接口，不代替读屏软件验收。
- [x] **M3.4d** [原生窗口](../apps/desktop/src/lib.rs)已在前台时不重复显示和抢焦。Windows x64 实测隐藏、最小化、125% 缩放和恢复原页，派发与页面反馈分别计时。[较早的 macOS Intel 样本](https://github.com/Yanhu007/rockfox-camp/actions/runs/50865790688/job/156999600398)菜单 P95 为 137.8 ms，高于建议的 100 ms；[ARM64 样本](https://github.com/Yanhu007/rockfox-camp/actions/runs/50865790688/job/156999600470)为 59.8 ms。两者都不是本次优化后的结论。
- [x] **M3.4e** [Windows 沉浸式标题栏](deployment.md#桌面设置)将品牌、页名、操作与窗控合并为 48 px 顶栏。Windows x64 [WebView2 驱动](../apps/desktop/examples/webview.rs)验证恢复页、设置、工作台、390 px 窄窗、最大化状态同步、最小化、关闭隐藏、重连与本地命令隔离。另用 Chromium 模拟桌面壳，检查七页在 312–1160 px 的 11 档宽度。未将拖动区域样式检查视为跨显示器拖动或 Windows 11 悬停贴靠验收。
- [x] **M3.4f** 接入更新菜单后，本地 Windows x64 [原生驱动](../test/verify-desktop.mjs)完成 20 次热态取样：菜单到页面交互 P95 为 71.3 ms，窗口还原 P95 为 216.0 ms。调试驱动使用临时用户和模拟服务，不替代其他架构及真实系统通知验收。
- [ ] **M3.4g-macOS · macOS 沉浸式标题栏** 2026-12-26，Apple Silicon [WKWebView 隔离驱动](../apps/desktop/examples/webview.rs)验证恢复页、设置页和工作台共用 48 px 顶栏、左侧窗控留白、390 px 窄窗、125% 缩放、模拟双击切换原生最大化与还原、最小化、关闭隐藏及重连。通过 AppKit 和 WKWebView 各自读取边界，核对 100% 缩放时原生红绿灯与网页顶栏内容的中心线均距顶部 24（误差不超过 1 点）。用户提供的 Apple Silicon 原生开发版恢复页截图确认红绿灯、Logo 和品牌名目视对齐，无独立标题条。Playwright 另验证工作台七页各五档宽度（312–1160 px），截图仅含 Web 内容。工作台和设置页原生截图、实际鼠标拖动、全屏切换与红绿灯操作待验；Intel 真机 Hold。
- [x] **M3.4g** Windows x64 的 [Chromium 与 WebKit 设置页](../test/verify-desktop.mjs)实测检查更新和下载后键盘焦点可恢复。下载按钮消失时回到「检查更新」，不会直接选中「重启并更新」；主动移走焦点则不抢回。覆盖进度、推迟、暂停、安装失败、手动恢复和断网提示，使用模拟系统接口。另在 312–1280 px 七档宽度检查更新就绪和恢复入口并存，未横向溢出，按钮最低文字对比度 11.76:1。
- [x] **M3.5** [两种顺序与跨端演练](ci-and-release.md#混装与跨入口任务)在 Windows x64 用隔离 npm 全局安装和 Release 程序目录部署通过。CLI 发起 Codex CLI 接入，App 观察同一任务，独立浏览器确认结果，退出 App 后 CLI 仍可查询相同实例和任务。模拟客户端仅下载和新建会话各一次；系统安装包见 M4.2、M4.3。
- [x] **M3.5a** [同一组控制通道用例](../test/camp-server.test.mjs)在 Windows x64 上分别注入 Windows x64、macOS ARM64 平台参数，逐一验证六项的目录、探测、安装或官方指引、统一路由、一次确认、启动失败、免重装重试和移除后禁止运行。VS Code 用合成组保留原生密钥引用；[扩展检测](../test/clientHub.test.mjs)区分用户目录、内置扩展、旧构建和损坏清单。使用真实临时文件、模拟供应商和安装启动器，未发起推理。

## M4 · 制品与发布演练

- [x] **M4.1** [公共载荷和发布清单](ci-and-release.md#公共载荷和发布清单)绑定版本、标签、源码、契约、状态格式与 SHA-256。实际 CLI 安装后复算摘要；[门禁测试](../test/release.test.mjs)用合成文件头覆盖四个 App 目标、平台/架构错配、重名、缺失及内容变化。签名和实装不计入此项。
- [x] **M4.2a** [原生构建链](../.github/workflows/release.yml)集中打包 CLI，四个原生目标装配同一公共归档；[安装验收](../test/verify-desktop-package.mjs)只在一次性托管运行器执行。Windows x64 与 ARM64 均已验证未签名 NSIS 安装、工作台和卸载。macOS 验收从临时目录的真实路径启动，不关闭 Tauri 的符号链接保护。
- [x] **M4.2** [同一提交 `adc059d` 的只读 CI](https://github.com/Yanhu007/rockfox-camp/actions/runs/50835480215) 九项全部通过：CLI 共用一次构建，Windows x64/ARM64 NSIS 与 macOS x64/ARM64 DMG 均在托管机实装未签名候选。逐个目标验证了两种安装顺序、同一任务及退出后查询；模拟供应商、客户端安装与会话，无发布凭据。此记录不替代后续版本 CI、真实授权或 M4.3 签名验收。
- [x] **M4.3a** [原生组件范围](../test/release.test.mjs)限制为目标系统和架构，拒绝缺失、额外或 PE 架构错误。Windows x64 实际 Release 运行目录的 npm 原生文件从 20 个减至 4 个（46,895,032 → 4,563,776 字节），已核对保留的许可文本、Broker 装载、双顺序混装与服务修复。未改变系统安装或宣称已获得再分发批准。
- [x] **M4.3b** [v0.1.0](https://github.com/Yanhu007/rockfox-camp/actions/runs/51351066192) 已完成两个 Windows 目标的签名、时间戳及 NSIS 实装，两个 macOS 目标的签名、公证、装订及 DMG 实装。2026-12-25 在 Windows x64 复算 [v0.1.3](https://github.com/Yanhu007/rockfox-camp/releases/tag/v0.1.3) `dependencies.json` 摘要并按四个目标三元组对照[普通依赖图](../scripts/inventory.mjs)：Windows 各 266 项、macOS 各 279 项，均一致。四目标同含 `cssparser`、`cssparser-macros`、`dtoa-short`、`option-ext`、`selectors`（MPL-2.0）及 `brotli`、`dpi`、`unicode-ident`（组合许可）。本机安装的 40 个 npm 组件名称与版本全部匹配；`@azure/msal-node-runtime@0.20.7` 声明 MIT，包内未找到独立许可或通知文件。
- [x] **M4.4a** [候选依赖清单](ci-and-release.md#候选依赖清单)绑定归档、版本、源码和平台，筛除作者、机器路径和下载地址。Windows x64 临时安装实测 CLI 解析到 40 个 npm 组件，解包 App 核对 40 个 npm 组件、229 个 Cargo 普通依赖和 4 个本机库。CI 分目标保存，不代表许可或发布审批通过。
- [x] **M4.4b** [发布中断的只读核对](ci-and-release.md#渠道中断后的离线核对)验证五份本地制品、npm 完整性和 GitHub 标签及安装资产。[合成演练](../test/release.test.mjs)覆盖单侧缺失、部分公开、待审批、重复资产、摘要冲突和退出码，不实际发布或修改标签。
- [x] **M4.4c.1** [Production 工作流](../.github/workflows/release.yml)与[本机签名助手](../scripts/production/local.mjs)接线。[离线测试](../test/production.test.mjs)覆盖批次错配、npm 冲突、CDN 字节校验、条件切换及旧任务拒绝。Windows 上用临时测试密钥验证四个更新目标的 Tauri 签名与 Minisign 复验，不是持证人签名或正式分发。
- [x] **M4.4c.2** [Camp CDN 目录与 Infisical 接入](release-and-updates.md#infisical-与-r2)：[离线回归](../test/production.test.mjs)核对 `apps/camp/production/` 的 12 个版本文件和唯一更新指针，模拟 OIDC、五项按名读取、端点错配、外部凭据隔离和跨目录拒绝。未使用真实云端凭据，线上写入和回读另验。
- [x] **M4.4c.3** [R2 真实前缀清理演练](release-and-updates.md#r2-版本目录与清理)：仅在授权的 `test/` 下验证三版保留两版、手建目录占位及控制台删除。最终 R2 与界面均无残留。使用本机授权，不代表 Actions OIDC 或正式发布已验证。
- [x] **M4.4c.4a** [历史清理](../scripts/production/retention.mjs)按成功批次和不可变校验清单限制删除范围。[隔离回归](../test/production.test.mjs)覆盖首发、跳号、失败批次、回读失败、归属不明、并发变化及中断续跑。使用 `v0.1.0`、`v0.1.2` 真实公开文件和模拟下一版验证选中 12 件旧文件；AWS CLI 在回环模拟端点通过条件读取、单键删除及缺失回读。不是生产删除证据。
- [x] **M4.4c.4** 2026-12-25 [v0.1.3](https://github.com/Yanhu007/rockfox-camp/releases/tag/v0.1.3)（`7973081`）[CDN 作业](https://github.com/Yanhu007/rockfox-camp/actions/runs/51728090591/job/160043712485)先核对 12 个版本对象和指针，再保留 `0.1.3`、`0.1.2`，逐项确认 `0.1.0` 的 12 个对象已从 R2 移除。公网复核新版全部摘要及代次 `51728090591`，上一版 12 个地址返回 200，更早版 12 个地址返回 404。GitHub 三个不可变 Release 各保留 8 个附件。失败与并发保护见 M4.4c.4a。
- [x] **M4.4c.5** [发布提示词](../.github/prompts/release.prompt.md)和[只读预检](../scripts/production/preflight.mjs)。汇总本机身份、保护规则、环境、签名与 App 放行配置缺项。[回归](../test/production.test.mjs)确认不查询 npm 或读取 Secret。未通过预检不得创建标签。
- [x] **M4.4c.6** 历史方案：Apple 签名和 CDN 分别使用 Infisical OIDC。[离线回归](../test/production.test.mjs)覆盖路径、按名读取、较大证书和错误格式拒绝。不代表已完成云端授权或实际公证。
- [x] **M4.4c.7** 历史方案：macOS 和 CDN 分用独立机器身份并拒绝共用身份 ID。M4.4c.15 改为[同一组织级身份](release-and-updates.md#infisical-与-r2)，项目仍按用途分开。
- [x] **M4.4c.8** [Windows 换机入口](../scripts/production/restore-windows.ps1)和 [Camp 更新签名身份](release-and-updates.md#infisical-与-r2)。[隔离回归](../test/production.test.mjs)覆盖无工具、首次登录、重复执行、脏检出拒绝、公开信息不一致和恢复不等于发布。已核对 Windows 云端两项、Camp 三项及 GitHub 公开映射；使用一次性测试密钥、模拟 OIDC 和真实签名工具验过四个平台的更新签名及指针。
- [x] **M4.4c.10** [App 标签发布](../.github/workflows/release.yml)与 [CLI 手动发布](../.github/workflows/release-npm.yml)分离。[预检回归](../test/production.test.mjs)覆盖无 npm 凭据、禁用 CLI、错误事件与版本；[清单回归](../test/release.test.mjs)覆盖四安装包、草稿、缺件和摘要冲突。内部共用归档不作为对外下载项。
- [x] **M4.4c.11** [网关验证](../.github/workflows/ci.yml)移除 macOS ARM64 的 Node 22.12.0 单独作业，保留三个系统的 Node 24 验证；最低运行版本不变。
- [x] **M4.4c.12** 仅 [App 正式标签](../.github/workflows/release.yml)自动触发，Gateway 和 npm 各自手动触发，普通推送和 PR 不启动工作流。[发布回归](../test/production.test.mjs)拒绝旧提交、其他分支或未保护的 `main`。四个原生目标的检查并入标签工作流，真实签名交付另验。
- [x] **M4.4c.13** `v0.1.0` 历史记录：旧 CLI 在 NSIS 回调中因缺少认证参数退出。助手 `3af1395` 用 SimplySign Desktop 和 SDK SignTool 续接原提交，两个安装包已在 [x64](https://github.com/Yanhu007/rockfox-camp/actions/runs/51351066192/job/159173778620) 和 [ARM64](https://github.com/Yanhu007/rockfox-camp/actions/runs/51351066192/job/159173778595) 验签实装。此路径不用于后续云签名。
- [x] **M4.4c.14a** [受保护的签名作业](../.github/workflows/release.yml)及[独立授权项](../scripts/production/infisical.mjs)接线，`ssign-core` 使用单个进程。隔离环境用 `v0.1.0` 两份原始请求验证来源证明并演练 Tauri/NSIS 六个签名位置，未重签旧制品。[回归](../test/production.test.mjs)覆盖错批次、重复或过期修改、拒绝及回调乱序；[恢复回归](../test/restore-windows.ps1)不装桌面签名客户端或 SDK。真实云签名另验。
- [x] **M4.4c.14b** [v0.1.1 首次云签名](https://github.com/Yanhu007/rockfox-camp/actions/runs/51544328960/job/159313006612)完成双架构主程序签名与验签，但新运行器缺少 `dist`，在 NSIS 封装前报 `ENOENT`，没有生成 Release。改为请求授权前创建父目录并独占输出目录；[回归](../test/production.test.mjs)覆盖全新目录及已有安装器拒绝。隔离演练另复现跨盘 `rename` 失败，改为不覆盖复制、复算 SHA-256 并再次验签。
- [x] **M4.4c.14c** 2026-12-24 [v0.1.2](https://github.com/Yanhu007/rockfox-camp/releases/tag/v0.1.2)（`5ca10cf`）首次完成[全云端签名发布](https://github.com/Yanhu007/rockfox-camp/actions/runs/51558346419)。[Windows 批签](https://github.com/Yanhu007/rockfox-camp/actions/runs/51558346419/job/159376048841)核实两份来源证明，一次授权签署并验签六个文件及时间戳，无本机签名步骤。[x64](https://github.com/Yanhu007/rockfox-camp/actions/runs/51558346419/job/159396754627) 和 [ARM64](https://github.com/Yanhu007/rockfox-camp/actions/runs/51558346419/job/159396754443) 签后实装、两种混装顺序及服务升级回退均通过；[macOS Intel](https://github.com/Yanhu007/rockfox-camp/actions/runs/51558346419/job/159347310974) 和 [Apple Silicon](https://github.com/Yanhu007/rockfox-camp/actions/runs/51558346419/job/159364974736) 完成签名、公证、装订和实装。
- [x] **M4.4c.14d** [GitHub 正式版](https://github.com/Yanhu007/rockfox-camp/actions/runs/51558346419/job/159400477485)为不可变 Latest，下载核对全部 8 个附件，来源证明覆盖 `SHA256SUMS` 的 13 项摘要。[CDN](https://github.com/Yanhu007/rockfox-camp/actions/runs/51558346419/job/159400928115) 回读 12 个版本文件后切换 `latest.json`。公网复核版本 `0.1.2`、提交、代次 `51558346419`、两份清单及下载摘要一致，未发布 npm 包。
- [x] **M4.4c.14e** `v0.1.3` [授权超时](https://github.com/Yanhu007/rockfox-camp/actions/runs/51728090591/job/159931898783)后未发布，原运行仅重开[签名作业](https://github.com/Yanhu007/rockfox-camp/actions/runs/51728090591/job/160037107509)，重新核实输入并取得新授权，未重建四个目标。[最终运行](https://github.com/Yanhu007/rockfox-camp/actions/runs/51728090591) 11 项作业成功，签名来源证明覆盖 13 项摘要。未触发 npm 或 Gateway 工作流。
- [x] **M4.4c** 2026-12-24 [App v0.1.0](https://github.com/Yanhu007/rockfox-camp/releases/tag/v0.1.0) 正式发布。受保护标签指向 `e81224e`；交接超时后在[原运行](https://github.com/Yanhu007/rockfox-camp/actions/runs/51351066192)复用四个构建，重验来源和输入摘要，完成 Windows 签名交接。不可变 GitHub Release 含四个安装包、四份校验附件。[CDN 作业](https://github.com/Yanhu007/rockfox-camp/actions/runs/51351066192/job/159176970910)核对 12 个版本文件并切换 `latest.json`；公网回读确认版本、提交、代次、清单和各下载摘要一致。未触发 npm。
- [x] **M4.4c.15a** 2026-12-26 复用原 Windows 身份并更名 `rockfox-production`。已回读 Infisical 组织角色 `No Access`、删除保护、四个 `Viewer` 项目、一个授权 `Member` 项目、OIDC 四环境枚举和标签限制。GitHub `INFISICAL_PRODUCTION_IDENTITY_ID` 与该身份一致；[工作流](../.github/workflows/release.yml)与[预检](../scripts/production/infisical.mjs)只用此变量。[离线回归](../test/production.test.mjs)验证按项目读取，缺失共享身份时不用旧变量兜底。未签名或发版，旧身份仍占用名额。
- [x] **M4.4c.15b** 2026-12-26 [App v0.1.4](https://github.com/Yanhu007/rockfox-camp/releases/tag/v0.1.4)（[`56f531f`](https://github.com/Yanhu007/rockfox-camp/commit/56f531ff35d01d53899d7697597969569e8a6e5f)）首次使用 `rockfox-production` 跑通四个发布环境，[11 项作业](https://github.com/Yanhu007/rockfox-camp/actions/runs/51915161603)一次通过。macOS 双架构签名公证、[Windows 单次授权](https://github.com/Yanhu007/rockfox-camp/actions/runs/51915161603/job/160515223550)、四目标签后实装与[更新签名](https://github.com/Yanhu007/rockfox-camp/actions/runs/51915161603/job/160524741363)成功。不可变 Latest 含 8 件附件，来源证明覆盖 13 项摘要。[CDN](https://github.com/Yanhu007/rockfox-camp/actions/runs/51915161603/job/160525403603) 回读并切换至代次 `51915161603`，公网 12 件均与清单一致，`0.1.3` 仍可用，`0.1.2` 的 12 件确认已删除且公网均为 404。未发布 npm，未替代 W5 / A5。
- [x] **M4.4c.15** 2026-12-26 单身份正式验收后，确认无在途发布、当前工作流和脚本无旧引用。经授权删除三个旧机器身份和四个旧分项变量，保留原 Windows 身份对应的 `rockfox-production` 及其删除保护。Infisical 回读为一个组织级机器身份、零个项目级机器身份。Camp 的四个只读项目、单独可写的临时授权项目及 GitHub 五个项目映射均保留。
- [x] **M4.4e** [渠道中断演练](../test/release.test.mjs)从四个安装器已公开且不可变的合成快照出发，第 3 件回读返回 503 时不切换指针；已存在内容冲突时不覆盖，同摘要续跑核对全部 12 件，最后才写指针，GitHub 快照仍匹配。[暂停保护](../test/production.test.mjs)验证普通发布和迟到的重试均在首次写入前停止。使用模拟 R2 和 HTTP 响应，未修改任何线上渠道。
- [x] **M4.5a** Windows x64 [双归档演练](ci-and-release.md#跨版本升级演练)：已实装 `8b6340a` → `7b154cd`、`7b154cd` → `e2cc626`，验证共享实例、失败恢复、兼容回退、损坏副本修复、依次卸载两个 CLI 后用户数据及私有备份字节不变。三个提交均为 `0.1.0`，以不同的源码提交和载荷摘要区分；使用模拟上游和启动登记。Windows/macOS Node 24 CI 增设固定基线，不代表签名 App 已完成升级。
- [x] **M4.5a.1** [归档读取回归](../test/release.test.mjs)覆盖清单读取和 App 实际解包。Windows 系统 tar 与 Git Bash 的 GNU tar 均从本地文件句柄读取，避免将盘符解析为主机。
- [x] **M4.5b** [跨产品版本切换](../test/verify-desktop-package.mjs)在 Windows x64 隔离目录通过：`7b154cd` CLI 启动，`b4ffe4e` 未注册的 Release App 复用并切换共享服务，WebView2 前后均进入工作台，旧 CLI 回退。移除两份来源后新 CLI 仍能访问同一回退实例。四个安装目标接入 CI，签名安装器覆盖升级另验。
- [x] **M4.5b.1** [Windows 运行前检查](../test/auth-state-clients.test.mjs)在 x64 上验证常驻 PowerShell 管道的 Unicode 回传、进程复用、失败后环境清理及私有文件 ACL。两个 Windows 架构都在构建前执行，不将 x64 结果视为 ARM64 已通过。
- [x] **M4.5b.2a** [Windows ARM64 对照](https://github.com/Yanhu007/rockfox-camp/actions/runs/50876809137/job/157037964966)确认独立 STA 命令和私有 ACL 通过，但原 `7b154cd` 归档无法自行建立服务。固定首个通过该前置检查的 `bfd8e2c` 为共同基线。[另一次冷启动](https://github.com/Yanhu007/rockfox-camp/actions/runs/50878386359/job/157043494512)超出旧的共用时限，改为单独核算默认冷启动和执行时间，显式命令时限仍覆盖两段。
- [x] **M4.5b.2** [Windows ARM64 实装记录](https://github.com/Yanhu007/rockfox-camp/actions/runs/50881970612/job/157055887725)：在 Windows 11 ARM64 从 `bfd8e2c` 切换至 `30bdef5`。原生 Worker、私有 ACL、双顺序 NSIS 安装、App 升级共享 Server、旧 CLI 回退及移除两个来源后查询均成功。该作业未签名，不代表早期 `7b154cd` 可在 ARM64 启动或当前整个矩阵已通过。
- [x] **M4.5c** [同一修订的四目标实装演练](#四目标实装演练)九项均通过。Windows 和 macOS 的 x64/ARM64 使用同一个 CLI 候选，完成安装、混装、共享服务升级与回退、卸载及保留查询。未执行签名 App 的覆盖安装。
- [x] **M4.5d.1** [应用更新入口](../apps/desktop/ui/settings.html)和[托盘 / 菜单栏](../apps/desktop/src/menu.rs)共用后台任务。启动与定时检查、手动检查、下载偏好、进度、稍后提醒、确认安装和恢复提示已接入。Windows WebView2 验证菜单打开设置及 Portal 无权发起更新；[设置页](../test/verify-desktop.mjs)用模拟更新状态在 Chromium 和 WebKit 验证手动下载、推迟和确认时暂停。
- [x] **M4.5d.2** [原生验签](../apps/desktop/src/updates/manifest.rs)与发布端公钥一致性门禁。使用 [v0.1.2 快照](../test/fixtures/updates)及四份实际更新包[离线验签](ci-and-release.md#桌面应用更新验收)，核对四目标、版本和文件摘要，解包两份 Mac 更新归档。此项不代表在 macOS 上实际执行过系统信任检查。
- [x] **M4.5d.3** [安装交接与重开核对](../apps/desktop/src/updates/mod.rs)绑定原批次，安装前重查指针和缓存。[隔离测试](../apps/desktop/src/updates/tests.rs)覆盖过期及冲突代次、暂停、版本不符、失效确认和重开时实际文件变化。未自动执行真实安装器。
- [x] **M4.5d.4** [服务切换保护](../packages/bootstrap/transition.mjs)在预览和持锁执行时检查版本。[独立安装测试](../test/verify-cli-package.mjs)验证旧入口拒绝降级且运行实例不变，显式回退仍可用。
- [x] **M4.5d.5 · 应用与托管服务联合更新** 2026-12-26，Windows x64 隔离验证。[原生更新器](../apps/desktop/src/updates/tests.rs)覆盖停服前落盘、忙时阻止安装、失败恢复、旧记录兼容与损坏载荷拒绝；[同目录演练](../test/verify-cli-package.mjs)核对前台拒绝、原端口重启、已停副本升级及数据保留。[跨目录演练](../test/verify-legacy-update.mjs)用 `0.1.0`（`966a579` 源码重建）和 `0.1.3`（`7973081` 归档）分别切到本轮开发包，验证独立旧进程退出、激活失败恢复、启动项变化拒绝和原端口交接。Chromium / WebKit 验证恢复确认和未知占用，WebView2 验证重连与普通退出。供应商、登录项及安装器使用替身，未覆盖日常安装。
- [x] **M4.5d.6 · 联合更新正式发布** 2026-12-26，[App v0.1.5](https://github.com/Yanhu007/rockfox-camp/releases/tag/v0.1.5)（[`faa1f64`](https://github.com/Yanhu007/rockfox-camp/commit/faa1f6457474494b8e2e54fa7b4f5de92a0d1bba)）[11 项作业首次运行成功](https://github.com/Yanhu007/rockfox-camp/actions/runs/51933326292)。macOS 双架构签名、公证及实装，[Windows 单次授权批签](https://github.com/Yanhu007/rockfox-camp/actions/runs/51933326292/job/160576597585)及双架构实装通过。不可变 Latest 的 8 件附件均已回读，来源证明与 13 项摘要匹配。独立核验两份 EXE 的发布者和时间戳、更新指针与四份更新签名、[CDN](https://github.com/Yanhu007/rockfox-camp/actions/runs/51933326292/job/160583086108) 的 12 件摘要。保留 `0.1.5`、`0.1.4`；`0.1.3` 的 12 件已从 R2 移除，公网均返回 404。Windows x64 隔离验证 `0.1.4` → `0.1.5` 服务升级与回退，不替代 W5 / A5 的签名 App 覆盖升级。未发布 npm。

### 四目标实装演练

[提交 `46d5beb` 的独立矩阵](https://github.com/Yanhu007/rockfox-camp/actions/runs/50883800404)使用 `bfd8e2c` 作为历史 CLI。四个原生作业均在对应架构的托管机安装未签名候选，并通过两种安装顺序、旧 CLI 启动、App 切换共享服务、CLI 回退、来源移除后的实例与目录查询。网关作业覆盖 Node 22.12/24，Windows 和 macOS Node 24 另验证双 CLI 归档、失败恢复及私有数据保留。上游和客户端安装使用替身。

下表是同一批作业构建安装器前的[调试驱动取样](ci-and-release.md#原生窗口响应取样)，每项各 20 个热态样本，单位为毫秒。

| 原生作业 | 仅菜单派发 P95 | 菜单到页面可交互 P95 | 隐藏窗口还原 P95 |
|---|---:|---:|---:|
| [Windows x64](https://github.com/Yanhu007/rockfox-camp/actions/runs/50883800404/job/157062576419) | 1.1 | 34.7 | 71.8 |
| [Windows ARM64](https://github.com/Yanhu007/rockfox-camp/actions/runs/50883800404/job/157062576254) | 0.7 | 33.1 | 24.5 |
| [macOS Intel](https://github.com/Yanhu007/rockfox-camp/actions/runs/50883800404/job/157062576226) | 2.8 | **130.9** | 154.6 |
| [macOS Apple Silicon](https://github.com/Yanhu007/rockfox-camp/actions/runs/50883800404/job/157062576299) | 1.0 | 68.5 | 132.9 |

四个窗口还原值均低于 500 ms。macOS Intel 的完整菜单反馈超过 100 ms 建议值，不能以 2.8 ms 的派发时间判定达标。仍需在参考设备上复核，M3.4 保持未完成。此表不证明后续提交、原生输入法、系统通知、实际授权、签名或公证已通过。
