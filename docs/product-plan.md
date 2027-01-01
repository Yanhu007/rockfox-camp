# Rockfox Camp CLI 与 App 产品方案

> 状态：[App v0.1.5](https://github.com/Yanhu007/rockfox-camp/releases/tag/v0.1.5) 已发布，支持[应用与托管服务联合更新](release-and-updates.md#用户如何更新)；CLI 的 npm 分发仍暂缓。进度与验收证据见[实施 Checklist](product-checklist.md)。本文定义目标体验、架构、发行命名和验收要求，不是当前安装指南。网关部署见[部署手册](deployment.md)，候选包制作见 [CI 与发布规范](ci-and-release.md)。

Rockfox Camp 是个人 AI 工作台。用户可以只安装命令行，也可以只安装桌面应用。两者同时安装时，共用一个本机服务、一套管理后台和一份用户数据，不要求重新登录、重新接入客户端或更换端口。

## 发布命名

| 产品 | 分发渠道 | 发布名或文件名模板 |
|---|---|---|
| Rockfox Camp CLI | npm Registry | 包名 `rockfox-camp-cli`，归档 `rockfox-camp-cli-<version>.tgz` |
| Rockfox Camp App | GitHub Releases · Windows | `Rockfox-Camp-<version>-windows-<arch>.exe` |
| Rockfox Camp App | GitHub Releases · macOS | `Rockfox-Camp-<version>-macos-<arch>.dmg` |

**包名与命令名分开。** 用户通过 `npm install -g rockfox-camp-cli` 安装，只使用 `rockfox-camp` 执行命令。仓库名和私有根包名仍为 `rockfox-camp`。目录和登录启动项统一命名的目标与切换策略见[命名改造](camp-naming.md)。

**App 文件名必须同时标明目标系统和 CPU 架构。** 用小写 `windows`、`macos` 和 `x64`、`arm64`，不直接使用构建机名称、`win32`、`darwin` 或仅靠扩展名区分系统。Camp 只对外发布 Production 正式版，`<version>` 为 `X.Y.Z`，不含标签前缀 `v`、预发布后缀或构建元数据。

以 `1.2.3` 为例（仅示意，不代表发布承诺）：

```text
rockfox-camp-cli-1.2.3.tgz
Rockfox-Camp-1.2.3-windows-x64.exe
Rockfox-Camp-1.2.3-windows-arm64.exe
Rockfox-Camp-1.2.3-macos-x64.dmg
Rockfox-Camp-1.2.3-macos-arm64.dmg
```

## 产品体验

| | Rockfox Camp CLI | Rockfox Camp App |
|---|---|---|
| 面向用户 | 终端用户、开发者和自动化脚本 | 日常使用 AI 客户端的桌面用户 |
| 安装前提 | 用户安装受支持的 Node.js 和 npm | 自带独立 Node.js 和所需平台依赖，不要求预装 Camp CLI |
| 主要入口 | 命令行，支持交互、脚本和 JSON 输出 | Windows 系统托盘、macOS 菜单栏和单实例应用窗口 |
| 管理后台 | `rockfox-camp portal` 唤起系统默认浏览器 | 应用窗口直接承载同一份 Admin Portal，也能在浏览器打开 |
| 任务执行 | 可在终端发起、跟踪、取消和恢复查看 | 可从菜单查看进度，在工作台处理需要确认的步骤 |

首次设置先识别已有服务和配置。已有用户直接回到工作台；新用户依次完成「连接账户 → 查看可用模型 → 添加客户端」。测试推理单独提示可能消耗额度，经同意后才发送。分别显示安装成功、配置已保存、进程已启动和原生调用成功，不能互相替代。

### CLI：不依赖图形后台完成管理

以下为目标命令示例。安装 npm 包本身不注册登录启动、不改写客户端配置。首次 `setup` 说明服务运行与同步范围，确认后再初始化或复用已有服务。

```sh
npm install -g rockfox-camp-cli
rockfox-camp setup
rockfox-camp status
rockfox-camp accounts login --provider github-personal
rockfox-camp models list --provider unified
rockfox-camp clients connect codex-cli
rockfox-camp portal --page clients
```

每个 Portal 业务操作都要有对应命令，不能用「打开网页继续操作」代替 CLI 实现。图表提供同口径的表格和 JSON，复制操作提供可直接使用的脱敏文本。登录授权、系统权限和 VS Code 原生密码框等步骤仍由用户完成。

| Portal 页面 | 目标命令族（省略 `rockfox-camp`） | 对齐范围 |
|---|---|---|
| 总览 | `overview`、`status`、`health` | 服务状态、账户健康、近期调用、异常建议、接入地址 |
| 供应商连接 | `providers list`、`accounts list/login/reauth/default/assign/remove` | 指定供应商和账户、查询与取消登录、说明移除影响 |
| 模型目录 | `models list/show/compare/refresh/test` | 搜索、筛选、分页、模型能力、端点、七类合成测试和请求 ID |
| 客户端接入 | `clients catalog/list/inspect/connect/repair/run/restart/remove`、`clients backups/restore`、`jobs list/watch/cancel` | 安装、配置预览、运行、任务进度、失败恢复、VS Code 写入与检测、通用接入 |
| 用量与配额 | `usage summary/history/settings/clear`、`quota`、`billing scopes/show` | 本机用量、长期趋势、保留策略、账户额度、官方账单；未知值不报零 |
| 请求诊断 | `logs list/show/summary` | 按来源、结果、账户、协议筛选，按请求 ID 定位和导出脱敏摘要 |
| 系统信息 | `system info`、`doctor`、`service`、`portal` | 版本、路径、限制、平台能力、登录启动、离线诊断和打开指定页面 |

- **交互模式：** 自动推导可确定的值，给出一次接入计划。替换其他配置、重启运行中的应用等风险需分别同意。新接入默认统一 Gateway，编辑保留原目标。
- **自动化模式：** `--plan --json` 返回限时计划 ID，`--apply <plan-id> --no-input --json` 执行已确认计划。必要时另给 `--allow-replace` 或 `--allow-restart`。条件变化则拒绝执行并提示重新预览。缺少授权或确认时不挂起等待输入。
- **结果和进度：** 标准输出只放结果，进度写到标准错误。JSON 携带契约版本、结果或错误码、下一步及适用的任务 ID。区分需登录、需确认、服务不可用和冲突的退出码。退出观察不取消任务，使用 `jobs watch <id>` 继续查看。
- **服务命令：** `start`、`stop`、`restart` 管理本机服务；`clients run`、`clients restart` 操作外部客户端。保留 `serve` 前台模式。`status` 和 `doctor` 不隐式启动服务。

### App：常用操作在系统菜单，完整操作在工作台

Windows 左键唤起或还原已有窗口，右键显示菜单；macOS 点击菜单栏图标显示原生菜单。使用 [Camp 营火图标](brand/README.md)，macOS 菜单栏使用适配深浅色的单色模板。重复打开只聚焦已有窗口。

```text
本机服务运行中
────────────────────
打开 Rockfox Camp
我的客户端              ›
添加客户端…
用量与配额
请求诊断
────────────────────
在浏览器中打开
系统信息
检查应用更新…
桌面设置…
退出桌面应用
```

「我的客户端」只列用户已添加的条目，遵循[客户端接入方案](client-hub.md)。桌面应用按实际状态提供「启动」「打开」或需确认的「重启」；CLI 提供「新建会话」。菜单不显示密钥、个人账户名、费用或请求正文。

| 场景 | 用户看到的内容与下一步 |
|---|---|
| 正在接入 | 菜单显示进度并定位原任务。总量可靠才显示百分比；否则显示阶段、已下载字节和耗时。 |
| 账户失效 | 指明有账户需要处理，点击进入对应授权流程。单个账户失效不等于服务离线。 |
| 应用更新 | 菜单和桌面设置共用[版本更新](release-and-updates.md#用户如何更新)。检查和下载不中断服务。「重启并更新」一次确认更新应用和托管服务，等旧实例退出、端口释放后再启动新版。原本停止的服务只更新副本，保持停止。 |
| 服务已停 | 原生恢复页提供「启动本机服务」，不依赖已经停止的 Portal。 |
| 端口冲突或版本不兼容 | 显示原因、重新检测和修复入口，不连接未知服务、不静默换端口。 |

「登录后启动本机服务」和「登录后显示系统菜单」分别设置。工作台的「系统信息 → 后台服务」可请求切换前者，需独立的本机系统弹窗确认；不能操作系统菜单自启。关闭窗口只隐藏，退出桌面应用只退出窗口和菜单。停止服务是独立操作，须提示活跃请求和安装任务的影响。

## 共享架构

**Camp 是 Rockfox 旗下的一个产品，App 和 CLI 是两种发行形态。** Camp Core 是业务模块，Camp Server 是运行它的唯一常驻服务。两种发行包都包含 Server 与 Portal，运行时由同一个实例提供与自身匹配的页面。

**远程访问（规划中，默认关闭）：** [一期](remote-gateway.md)只对外提供经鉴权的模型查询与推理。用户必须在运行 Camp Server 的机器上生成并获取远程专用 API Key，再到客户端所在机器手动配置。两台机器间如何安全传递密钥不在一期范围内。多账户、多用户、第三方登录和通过独立门户远程管理密钥属于二期愿景（Hold，暂不排期）。两期都不开放本机管理后台。进度见[实施清单](product-checklist.md#远程网关与密钥门户)。

**产品遥测（规划中）：** 按 [Rockfox 多产品遥测方案](telemetry.md)，同一状态目录中的 App、CLI 和工作台共用 `camp` 的统计与开关。一期只统计首次启用、主动活跃及平台和版本分布，不读取本机用量或审计；业务遥测暂缓。进度见[实施清单](product-checklist.md#产品遥测)。

```mermaid
flowchart TB
    CLI[Camp CLI] -->|管理命令| IPC[当前用户本机管理通道]
    CLI -->|portal| Browser[系统浏览器]
    Shell[Camp App 原生菜单] -->|快捷操作| IPC
    Shell --> Window[App 窗口]
    Browser --> Portal[同一份 Admin Portal]
    Window --> Portal
    subgraph Server[Camp Server · Node.js]
        HTTP[同源 Admin API] --> Core[Camp Core · 统一操作契约]
        IPC --> Core
        Core --> Services[账户、目录、接入任务、用量、诊断]
        Core -->|目录和测试| Gateway[正式推理网关]
        Services --> Adapters[平台适配与私有状态]
    end
    Portal --> HTTP
    Clients[外部 AI 客户端] --> Gateway
```

### 从现有代码渐进拆分

| 现状 | 目标职责 |
|---|---|
| [cli.mjs](../cli.mjs) 的 `serve` 同时初始化服务、目录监听、定时刷新和同步 | 提取 `packages/server` 统一启动与关闭过程。CLI 和 App 不各自启动同步器。 |
| [admin.mjs](../admin.mjs) 和 CLI 各自处理测试与配置 | 提取 `packages/core` 和 `packages/contracts`。例如当前 CLI `smoke` 仅支持三类，目标与 [Portal 七类能力](../capabilities.mjs)对齐。旧命令和 HTTP 路由逐步变为适配层。 |
| [server.mjs](../server.mjs)、[providers.mjs](../providers.mjs)、[clientManager.mjs](../clientManager.mjs) | 复用正式推理、身份、审计与安装机制。模型发现和合成测试走正式网关，标记管理来源，不计为客户端原生调用。 |
| [admin](../admin/) 与平台脚本 | 复用前端为 `apps/portal`，增加 `apps/cli`、`apps/desktop`。由 `packages/bootstrap` 统一发现服务，`packages/control-client` 封装管理调用，`packages/platform` 处理操作系统差异。 |

保持单仓库，先分离职责并建立契约测试，再迁移目录。桌面端推荐 Tauri 2，Windows 使用 WebView2，macOS 使用 WKWebView。Rust 只负责原生入口、窗口、通知和恢复页。先验证双平台安装包、登录回调、原生 Broker、键盘、缩放、中文输入和焦点恢复，再确定正式选型。

### 统一协议适配层

**目标：客户端按自己的协议工作，用户始终知道实际使用的账户和模型。** `packages/protocols` 是 Camp Server 内的 Node.js 模块，随 CLI 和 App 共用载荷发布。不安装 CC Switch，不转交凭据，不增加第二个端口、常驻服务或独立账户库。参考 [Agnes 的 Claude Desktop 集成指南](https://wiki.agnes-ai.com/zh-Hans/docs/cid4)、[CC Switch 的模型映射和格式转换](https://github.com/farion1231/cc-switch/blob/v4.0.63/README_ZH.md#本地路由与故障转移)与协议文档，独立实现并维护契约测试。若以后直接引入第三方代码，须核对来源和许可并随包保留声明。

```mermaid
flowchart LR
    C[客户端] --> G[认证与端点准入]
    G --> M[解析真实供应商 / 账户 / 模型]
    M --> P{匹配显式兼容规则}
    P -->|否| N[原生协议]
    P -->|是| T[请求转换]
    N --> U[上游调用一次]
    T --> U
    U --> O[原生透传或对应的 JSON / SSE 输出]
    O --> A[统一终态、用量与诊断]
    O --> C
```

**模型映射和报文转换是两件事。** 目录声明某个接口，并不保证客户端能选择该模型。Windows Claude Desktop `20.3155.1` 的实机案例中，Agnes Flash 的 Messages 启动检查返回 200，但客户端在生成 `availableModels` 前移除了五个非 Anthropic ID。单改请求格式或重排清单都不能解决选择器问题。

| 边界 | 设计 |
|---|---|
| 客户端接入 | CLI、Portal 共用预览与确认。Claude Desktop 兼容模式把 Sonnet、Opus、Haiku 三个客户端档位显式绑定到一个真实模型；界面标注真实模型和映射关系，三个档位不计为三个上游模型。优先展示同账户可用的 `agnes-3.0-flash`。保留原生 Claude 接入，不改组织策略、第三方账户或全局 Claude Code 设置。 |
| 身份和路由 | 默认统一入口按完整模型 ID 定位；指定账户用原始 ID。映射限定在专用客户端身份和专用路径，配置绑定精确目标；客户端查询、推理和工具回合使用同一目标。禁止向公共目录发布虚构模型。未知档位、冲突账户、失效或禁用目标明确拒绝；不按名字猜测或换账户。 |
| 协议选择 | 默认保持原生。首批例外是 Codex → Agnes 的 Responses 与 Claude Desktop 映射 → Agnes 的 Messages，均用 Chat Completions 请求上游。原生 Messages、普通 API、VS Code 和 Antigravity 不因新增规则而切换协议。没有对应规则或能力时不尝试其他上游。 |
| 报文与工具 | 每种接入协议分别实现请求和输出，复用 Chat 帧解析、工具身份、参数校验和终态规则，不把 Messages 串行转换为 Responses 再转 Chat。保留多轮工具 ID、图片、并行结果和可用的用量字段；不在网关执行工具。不可表示的行为拒绝；允许省略的提示项在诊断中逐项标记。 |
| 流式与失败 | 共用取消、超时、背压、输入及输出上限。正文增量及时发出，工具必须等整批参数、结束原因和 `[DONE]` 校验完成才交付。用量尾包不等于成功。中断、截断、上游拒绝分别处理，不重放，不伪造成功或凭据校验结果。 |
| 发布与回退 | 验收包括原生路径字节保真、两种路由、错误矩阵、脱敏、双引擎和独立包。实际设备与模拟上游分开记录。更新时不自动改写已安装客户端；通过原有接入确认和备份恢复切换，撤回映射后原生端点仍可用。 |

扩展按已验证的客户端需求增加协议对，而不是强制所有请求经过 Chat。Messages 与 Responses 直转、Gemini Native 等后续工作及跨平台验收只在[实施 Checklist](product-checklist.md#统一协议适配层)跟踪。

### 操作、并发与安全

1. **同一操作，同一结果。** 为每个业务动作登记操作 ID、输入输出、平台能力、风险、命令和契约测试。以 `clients.connect` 为例：识别目标 → 生成计划 → 用户确认 → 复核文件、目录快照、账户和进程 → 按需安装、配置和启动 → 记录分步结果。
2. **任务归 Server。** 跨入口按任务 ID 查看同一份进度。断线后恢复查询，不自动重放写操作或推理。按实际配置文件串行写入并复核，尤其注意 Codex 桌面版与 CLI 共用配置。隐藏窗口停止高频刷新，系统菜单只读轻量摘要，不为展开菜单扫描所有客户端。
3. **管理与推理权限分离。** CLI 和原生菜单使用当前用户专属的 Windows 命名管道或 macOS Unix 域套接字，验证访问权限与实例身份。本机 Admin Portal 保留回环监听、Host、Origin、CSRF 和 HttpOnly 会话校验。推理密钥不能用于管理，不进入 URL、命令参数、网页或日志。远程访问一期只在服务器本机交付新生成的远程密钥，不复用 `proxy.key`、本机客户端密钥或上游凭据。
4. **最小化桌面权限。** WebView 只加载已验证的本机 Portal，不暴露通用文件、Shell 或进程接口。外部授权交给系统浏览器或 Broker。GitHub 优先复用 `gh` 和系统凭据库；缺少依赖时在连接页引导安装并复检。M365 保持 Windows 实验性支持，macOS 不承诺该能力。

## 同机共存、升级与恢复

实例按**系统用户和实际状态目录**区分。CLI 和 App 先发现并握手，校验实例身份、协议主版本和能力；确需启动时先取得启动锁，再查一次。Server 持有运行锁，另一入口等待就绪。不能只凭 PID 或端口认定服务身份。

| 场景 | 处理规则 |
|---|---|
| 只装 CLI 或 App | 安装包自带所需业务代码和 Portal。CLI 使用受支持的 Node；App 自带运行时。 |
| 同机混装或同时启动 | 复用兼容实例。一次只允许一个监听实例、一套调度器和一个状态写入者。 |
| CLI 命令结束、窗口关闭或 App 退出 | 已启动的后台服务和任务继续，外部客户端不退出。显式前台 `serve` 仍由终端管理。 |
| 明确停止服务 | 停止新请求、等待安全点，不中断不可取消的安装。保持已停状态，不因菜单查询或后台轮询重新拉起。 |
| 版本不一致 | 普通打开复用兼容实例，不覆盖用户选择的回退版本。确认桌面更新才联动切换；服务忙、前台运行或无法核验时不强停。协议不兼容只允许诊断和受控升级。不自动降级。 |
| 仅卸载 CLI 或 App | 保留另一入口和共享运行环境。单独提供停用登录启动、卸载服务和删除数据的操作，删除个人数据另行确认。 |

版本化的 Server 运行目录与用户状态分开。固定启动器指向已验收版本，不依赖临时目录、可被替换的 npm 全局包路径或 App 窗口进程。Windows 使用当前用户计划任务，macOS 使用 LaunchAgent；同一用户下不重复注册服务。

**品牌切换：** 新旧状态独立，不迁移账户、密钥、用量或客户端配置。只在确认桌面更新或选择恢复页的「停止旧版并启动新版」后，核实旧版托管实例及登录启动项，在原端口交接并沿用已开启的登录自启。日常启动、CLI 安装和菜单轮询不做交接。详见[切换与回退](camp-naming.md)。

## CI 与分发计划

App 和 CLI 使用同一源码版本，但可分别发布、重试和撤回推荐。[App 标签发布](../.github/workflows/release.yml)和 [CLI 手动发布](../.github/workflows/release-npm.yml)各有独立开关，默认关闭。两者均核对受保护 `main` 最新提交，不等待[手动网关验证](../.github/workflows/ci.yml)。标签规则、签名交接和用户确认更新见[发布与自动更新设计](release-and-updates.md)。

1. **PR 和普通推送：** 不自动运行 Actions。网关验证按需手动选择平台，使用只读权限，不接触发布凭据。
2. **App 标签构建：** 先合入 `main`，再由所有者新建指向其最新提交的受保护 `vX.Y.Z` 标签。公共业务 JS、Portal 和契约只构建一次，分别装配平台原生依赖。记录公共内容摘要、接口版本、状态格式和源码 SHA。
3. **CLI：** 根包保持 `private: true`。从独立发布目录生成 `rockfox-camp-cli` 清单和归档，核对 `name`、`bin`、版本与文件名，在干净环境全局安装同一 `.tgz`。首次发布确认包名和所有者权限，后续使用 GitHub Actions OIDC。
4. **App：** 按目标系统和架构生成安装包。Windows 使用当前用户级 NSIS、代码签名与时间戳；双击后只显示进度，成功后自动打开 Camp，覆盖安装沿用原位置，不重启系统。macOS 对内嵌二进制和应用签名、公证并装订。先核实 Node、原生依赖的再分发许可和签名资质。仅交付实装验收通过的目标组合。
5. **发布门禁：** 按[发布命名](#发布命名)逐一核对文件名、实际目标平台和架构。漏写 `cli`、缺少平台、标签与版本不一致、文件重名或缺少已声明的目标均阻止发布。对最终签名制品生成 SHA-256、依赖清单、来源证明和恢复说明。
6. **授权与撤回：** 正式标签触发构建，[Windows 云签名](release-and-updates.md#windows-云签名一次授权零本机签名环境)仅在双架构输入就绪后通知持证人一次。验收通过后自动公开 GitHub 正式 Release，核对不可变附件后再上传 CDN，最后更新唯一的 `latest.json`。部分失败时暂停，按版本和摘要核对后续发。撤回 App 推荐不覆盖旧制品、不移动标签、不改 npm `latest`。
7. **换机零签名依赖：** 发起机器不再承担签名、封装和回传。持证人以账号和手机在可信入口授权本次发布，不依赖原电脑、常开的终端或桌面签名客户端。平台签名、Camp 更新签名和 CDN 共用 Rockfox 组织的[一个发布身份](release-and-updates.md#infisical-与-r2)，分项目存放、按作业读取；不复制个人凭据或在 CI 中保存验证码种子。
8. **CDN 保留期：** 新版及正式指针回读成功后，保留本次和上一成功发布。按成功批次与不可变附件摘要核实[历史清单](release-and-updates.md#r2-版本目录与清理)，只移除更早的已核验对象，不影响其他产品和 GitHub Releases。

## 实施顺序与验收

| 里程碑 | 交付及通过条件 | 初估 |
|---|---|---|
| M0 验证边界 | 清点七页操作与旧命令差异；两平台桌面壳加载 Portal，验证登录、Node 与 Broker 打包 | 3–5 人日 |
| M1 共享服务 | 提取启动、发现、锁与版本握手，跑通一条跨入口接入任务；并发启动无重复实例 | 8–12 人日 |
| M2 完整 CLI | 七页业务能力逐项对齐，交互、自动化、错误恢复、兼容命令及 npm 安装演练通过 | 12–18 人日 |
| M3 桌面应用 | 两平台菜单、单窗口、离线恢复、登录启动和新旧状态隔离通过；无预装 Node/npm 也能使用 | 10–15 人日 |
| M4 发布演练 | 签名、安装、混装、升级、回退、卸载和 GitHub、npm、CDN 部分失败恢复均经过验证 | 7–10 人日 |

合计约 40–60 人日，不含外部资质申请。M0 后重新估算，M1 完成后 M2 与 M3 可并行。首版不做云端账户、跨设备同步、远程管理、第二套 Portal、应用商店分发或静默自更新。Linux 保留现有 CLI 实验范围。

**首个端到端演示：** CLI 发起 Codex CLI 接入，App 查看下载进度，浏览器查看结果。退出 App 后 CLI 仍可查询同一任务，外部客户端继续使用原服务。全程不重复下载、不二次写入、不重新登录。

正式发布前还应满足：

- 七页新增业务动作必须有 CLI 映射及对照用例；纯界面动作标明等价输出或豁免原因。入口之间的确认、权限、结果与错误语义必须一致。
- 对照[客户端注册表](../clientRegistry.mjs)，在 Windows 和 macOS 逐项记录六个客户端的发现、探测、接入、运行及恢复结果；平台例外附证据。浏览器回归不能代替实际安装和原生窗口验收。
- 建议性能目标：参考机热态菜单反馈 P95 不超过 100 ms，已加载窗口恢复 P95 不超过 500 ms。冷启动单列，测到窗口可操作为止，不用接口返回耗时代替。
- 自动化按[工程手册](engineering-handbook.md#测试规范)隔离用户目录、状态、环境和上游。真机授权与真实推理需单独同意。

参考：[Tauri 系统菜单](https://v2.tauri.app/learn/system-tray/) · [独立运行时](https://v2.tauri.app/develop/sidecar/) · [WebView 权限](https://v2.tauri.app/security/capabilities/) · [桌面分发](https://v2.tauri.app/distribute/) · [npm 可信发布](https://docs.npmjs.com/trusted-publishers/)
