# Rockfox Camp 内置 CLI 命令手册

CLI 随桌面 App 安装、更新和卸载，不单独发布到 npm，也不自动添加全局命令。日常管理直接用工作台和桌面设置即可。以下命令用于诊断和自动化，参见[实施进度](product-checklist.md)。

## 调用内置命令

下文用 `rockfox-camp` 作为简写。需要在终端操作时，按系统选择一段命令，只在当前终端定义简写。使用已核验的 App 安装目录，不要指向下载或临时解压目录。从源码开发可直接用 `node cli.mjs` 代替 `rockfox-camp`。

**macOS**（按实际 `.app` 位置调整）：

```sh
camp_runtime="/Applications/Rockfox Camp.app/Contents/Resources/runtime"
rockfox-camp() { "$camp_runtime/node" "$camp_runtime/cli.mjs" "$@"; }
rockfox-camp --version
```

**Windows**（在已安装的 `rockfox-camp.exe` 所在目录打开 PowerShell）：

```powershell
$CampRuntime = (Resolve-Path -LiteralPath '.\runtime' -ErrorAction Stop).Path
function rockfox-camp { & "$CampRuntime\node.exe" "$CampRuntime\cli.mjs" @args }
rockfox-camp --version
```

## 本机服务

```sh
rockfox-camp doctor
rockfox-camp setup
rockfox-camp status --json
rockfox-camp portal --page clients
```

- `setup` 优先连接已运行的 Camp。新用户确认后初始化并在后台启动。`start` 显式启动或复用，`serve` 保留为前台运行。启动后会按原规则同步受管模型目录。
- `status` 和 `doctor` 可在离线时运行，不创建状态或拉起服务。`--version` 查看 CLI 版本。若旧服务占用端口但不支持控制通道，先核实启动方式，按[部署手册](deployment.md)处理；不会自动强停旧进程。
- `stop`、`restart` 需要确认。授权、请求、同步或安装进行中时拒绝停止，不会关闭外部客户端。重启沿用状态目录和当前端口。
- 安装版首次后台启动会在[托管服务运行目录](deployment.md#托管服务运行目录)保存已验证版本，之后复用它及原端口。桌面应用的「重启并更新」会[一起更新托管服务](release-and-updates.md#用户如何更新)。`status --json` 中的 `version`、`revision`、`payloadSha256` 对应实际运行的服务。
- `portal` 在系统浏览器中打开 Admin Portal；`--print-url` 仅输出地址。`--page` 可选 `overview`、`connections`、`models`、`clients`、`usage`、`diagnostics`、`settings`。服务已停时须显式启动。

### 升级托管服务

手动安装新版 App 后，可以在「桌面设置 → 本机服务 → 升级本机服务」确认升级。使用内置 CLI 时，先运行 `rockfox-camp service update --plan`，核对原版本、目标版本、提交和端口，再运行 `rockfox-camp service update --apply PLAN_ID`。交互终端也可以直接运行 `rockfox-camp service update`，在提示中确认。计划绑定当前实例和目标版本，不能替换路径、端口或账户。

`service update` 只使用当前 App 附带的服务，不下载软件，也不能指定历史版本。若应用比已托管的服务旧，`update` 和 `repair` 的预览与执行都会返回 `RUNTIME_DOWNGRADE`，请先更新桌面应用。

服务需正在运行且没有未结束的工作。升级时会短暂停服，备份私有状态，核验健康、工作台和目录同步范围；可能访问已授权账户的模型目录，不做推理。`validating` 表示正在校验，尚未恢复使用。新版激活失败时，Camp 会尝试在原端口恢复原服务。`RUNTIME_RESTORED` 表示升级未完成但原服务已恢复；`RUNTIME_RECOVERY_REQUIRED` 表示未能确认恢复，请先检查服务、端口和私有备份。旧品牌服务使用[专门的交接流程](camp-naming.md#旧服务交接)。

### 登录启动

首次使用安装版先 `setup`。`service startup` 核对当前用户的登记；`service startup --set on|off` 经确认只改变下次登录时是否启动服务，不改变系统菜单或当前服务。Windows 只管理 `Rockfox Camp Server`，macOS 只管理 `com.rockfox.camp.server`。不会迁移旧服务，也不会改写未知的同名任务。见[设置登录启动](deployment.md#设置登录启动)。

```sh
rockfox-camp service startup --json
rockfox-camp service startup --set on --confirm --no-input
rockfox-camp service status
```

`kind: none` 表示未登记，`managed` 表示已核对启动定义，`unverified` 表示不能确认归属。`managed: true` 只说明存在托管服务副本。查看是否已开启要读 `enabled`，查看当前服务是否运行要读 `service status` 的 `status`。工作台发起的变更必须在本机系统弹窗确认，网页中的 `confirm` 不能代替系统确认。

### 诊断与修复

`doctor --json` 的 `dependencies` 标明能否找到 GitHub CLI，以及 Windows 的 Microsoft 365 授权组件能否加载。`m365Broker` 仅在原生插件报告可用时为 `true`；组件缺失或本机无法加载时为 `false`，非 Windows 为 `null`。检查不会枚举账户或申请令牌，不能作为已授权的证明。缺少 GitHub CLI 时，可在「供应商连接」点击官方安装页，安装后选择「重新检测」。若当前服务来自旧终端或自定义 PATH，需从正确的环境重新启动服务。

若独立服务副本损坏，先安全停止服务，再从可信安装版运行 `service repair --plan`。核对目标版本后用 `service repair --apply PLAN_ID` 重建副本。修复会复核内置 Node 和启动器，保留原文件、数据、端口和停止状态；确认后再运行 `start`。目录绑定或状态格式无法确认时不要手动删除目录。如果损坏的是 App 本身的文件，先重新安装 App。

## 总览和系统信息

`overview` 列出当前工作台、供应商、客户端数量、健康建议和近期请求；`health` 仅返回健康分析。`system info` 显示当前运行时、平台能力、限制和路径，`service status` 查看服务与登录启动状态。离线时无法从服务核实的登录启动状态标记为未知。`status` 仅查询轻量摘要，不刷新账户或客户端。

`system open-directory` 经确认打开正在运行的服务的数据目录，不接受路径参数。

### 基础使用统计

```sh
rockfox-camp telemetry
rockfox-camp telemetry --example
```

对应「系统信息 → 隐私与数据」。这些命令需要正在运行且支持该功能的本机服务，不会为统计启动服务，本身不计活跃。`--example` 显示合成示例，不显示你的历史；支持 `--json`。未放行的版本只提供状态和示例，不发送数据。

一期基础统计只读，没有用户开关。正式放行后，App、CLI 和浏览器工作台在同一状态目录每个 UTC 活跃日最多生成一份报告，用于统计启用、活跃、系统和版本。不发送账户、对话、客户端配置、模型调用或设备标识。本机「用量与配额」的历史记录设置不影响基础统计。

CLI 仅在用户回答已有交互提示且管理操作成功后才可能计入活跃。不记录答案，不增加额外问题。仅继承终端、无需问答或以 `--json`、`--no-input` 运行不计活跃。

## 供应商与账户

```sh
rockfox-camp providers list
rockfox-camp accounts list --refresh
rockfox-camp accounts login --provider github-personal
rockfox-camp accounts reauth --provider github-personal --account octocat
rockfox-camp accounts status --provider github-personal
rockfox-camp accounts cancel --provider github-personal
rockfox-camp accounts default --provider github-personal --account octocat
```

`accounts assign` 为待分类的 GitHub 账户指定供应商，`accounts remove` 移除指定账户，两者都使用 `--provider` 和 `--account`。删除 GitHub 账户会让本机 `gh` 退出该账户。非交互操作需要 `--confirm`，设备登录只返回当前进度，用 `accounts status` 跟踪。一次性验证码仅显示在交互终端，不写入 JSON 或日志。Windows M365 更新认证时须在系统授权框选择原绑定，其他身份不会作为该账户保存。

**Agnes**：在[开发者控制台](https://platform.agnes-ai.com/)创建 API Key。运行以下命令，确认后粘贴密钥（不回显）。Camp 只读取模型目录，成功后将密钥保存到系统凭据库，并返回本机账户 ID。

```sh
rockfox-camp accounts login --provider agnes
rockfox-camp accounts list --provider agnes
rockfox-camp models list --provider agnes
```

更新使用 `rockfox-camp accounts reauth --provider agnes --account ACCOUNT`，把 `ACCOUNT` 换成列表中的 ID。脚本可在登录或更新命令中加 `--key-stdin --confirm`，由可信密钥管理工具通过管道传入单个密钥。不要把密钥写进命令参数。`accounts remove` 只删除本机凭据和账户目录缓存，不撤销 Agnes 平台的密钥。

**智谱 GLM 只需 API Key**，个人编程套餐同样在智谱生成密钥。将密钥安全地注入本次命令的 `ZHIPU_API_KEY` 环境变量，不要放进命令参数。服务不从环境自动导入密钥。

```sh
rockfox-camp accounts login --provider zhipu
rockfox-camp accounts list --provider zhipu
rockfox-camp models list --provider zhipu --account key-1
```

将 `key-1` 替换为上一步返回的本机账户 ID。用 `accounts reauth --provider zhipu --account key-1` 更新同一账户的密钥。保存和读取内置目录不验证授权或发起推理。删除只移除本机密钥，不撤销智谱平台上的密钥；删除默认账户后，如有其他账户，请用 `accounts default` 明确指定新的默认账户。编程套餐请在[智谱指定的工具](https://docs.bigmodel.cn/cn/coding-plan/tool/others)中验证。

## 模型目录与测试

```sh
rockfox-camp models list --wire responses --search codex
rockfox-camp models refresh --provider github-personal --account octocat
rockfox-camp models compare --left github-personal/octocat --right github-emu/work_emu
rockfox-camp models show --model github-personal/octocat/gpt-6.1-sol
rockfox-camp models test --provider github-personal --account octocat --model gpt-6.1-sol --wire responses
```

新命令默认查询统一目录，按完整模型 ID 选择。`models list` 和 `models refresh` 复用 Portal 分页校验，支持 `--category`、`--wire` 和 `--search`。对比不改变默认账户。`models test` 仅在确认后调用上游，可能消耗额度；支持 `responses`、`messages`、`chat`、`embeddings`、`images`、`decisions`、`systemone`。只支持一个协议时自动选择，否则要求指定。原 `models` 无子命令调用和 `smoke` 保留兼容语义。

## 客户端和任务

```sh
rockfox-camp clients catalog --kind cli
rockfox-camp clients list
rockfox-camp clients inspect codex-cli
rockfox-camp clients connect codex-cli --plan --json
rockfox-camp clients connect codex-cli --apply PLAN_ID --no-input --json
rockfox-camp jobs list
rockfox-camp jobs watch JOB_ID
rockfox-camp clients run codex-cli --action session
```

把 `PLAN_ID`、`JOB_ID` 换成输出里的 `planId`、`job.id`。接入计划有效期 5 分钟，一次使用，服务重启后失效。`--apply` 不允许再传供应商、模型或启动偏好。普通交互直接运行 `clients connect CLIENT`；可指定 `--provider`、`--account`、`--model` 或 `--no-launch`。替换其他配置、重启已有进程须额外确认（脚本分别用 `--allow-replace`、`--allow-restart`）。`clients repair` 使用同一计划流程。

`clients connect antigravity-cli` 和 `antigravity-app` 使用 Chat Completions，`clients connect claude` 使用 Messages，不按模型品牌限制接入。Claude Desktop 的显式模型列表变化后，用 `clients repair claude` 复核并更新。Windows 上安装计划若有 `release.interactive: true`，请在官方 Claude Setup 窗口完成系统授权或选择不安装 Cowork；`--no-input` 不代替系统确认。

切换 VS Code 模型组的网关也需要确认替换。请先通过 `Chat: Manage Language Models` 中该组的齿轮，在原生密码框更新目标网关的 `vscode.key`，再执行 `clients connect vscode`。`--allow-replace` 只允许覆盖模型配置，不替换 VS Code 保存的密钥。

交互模式会跟踪安装，非交互默认返回任务 ID，`--wait` 跟踪至终态。`jobs list` 只保留最近任务，`jobs cancel JOB_ID` 仅在可取消阶段生效。`clients install CLIENT` 仅安装；VS Code 初装后仍需在原生密码框完成建组和密钥设置，再用 `clients connect vscode` 写入模型，或 `clients verify vscode` 检测已有配置。`clients vscode-models` 查看不含密钥的模型项，`clients api` 显示通用接入地址和密钥文件位置。

`clients run CLIENT` 按状态打开、启动或创建会话，不会重启。`clients restart CLIENT` 需另行确认。`clients backups CLIENT` 列出备份，`clients restore CLIENT BACKUP_ID --plan` 预览，去掉 `--plan` 才能确认恢复。Codex CLI 与桌面版共用配置和备份。`clients remove CLIENT` 仅从列表移除，不卸载软件或删除配置。

`clients shortcuts` 读取系统菜单使用的摘要：已添加的客户端、可用操作、最近任务，以及工作台上次刷新时是否发现账户需要重新授权。不会为读取菜单重新查询供应商或扫描客户端。`--refresh` 仅重新检测个人列表。状态不确定时进入客户端页检查；提示重启不代表已同意重启。

## 用量、趋势与官方账单

```sh
rockfox-camp usage summary --range 24h
rockfox-camp usage history --days 30
rockfox-camp usage settings --retention-days 90 --enabled true
rockfox-camp quota --provider github-personal --account octocat
rockfox-camp billing scopes --provider github-personal --account octocat
rockfox-camp billing show --provider github-personal --account octocat --organization example-org
```

`usage summary` 按本机可读审计窗口统计，支持 `--range 1h|24h|7d|30d`、`--provider`、`--account`、`--model`（模型趋势）。与网关用量页一样，分别提示当前时段、供应商和账户因条数上限未计入的调用次数，以及无法解析的日志条数。连接旧版服务时只能根据最早载入时间提示可能的缺口。

`usage settings` 不带修改参数时查看设置，`--max-bytes` 控制容量。`usage clear` 只清空长期汇总，保留策略及审计日志。修改、清空均需确认。`quota` 和 `billing` 使用指定 GitHub 账户；`--refresh` 强制刷新，`billing show` 可指定 `--year`、`--month`，未指定组织时查询个人账单。

## 请求诊断

```sh
rockfox-camp logs list --source client --outcome issues --action responses
rockfox-camp logs show REQUEST_ID
rockfox-camp logs summary --search 429 --json
```

`list`、`summary` 在最近 `--limit` 条记录内筛选（默认 250，最多 500）。可指定 `--provider`、`--account`、`--source client|admin`、`--search`、`--outcome` 和 `--action`。`show` 按 ID 检索当前和轮转日志，找不到时报告 `ROTATED_OR_MISSING`。对外分享优先使用 `summary` 并自行复核；`list --json` 与 `show` 可含本机可见账户和模型名。

## 命令约定

`rockfox-camp help` 查看命令，`rockfox-camp portal --help` 查看单项用法。默认通过私有状态目录发现服务，指定 `--port` 时要求已有实例端口匹配。`ROCKFOX_CAMP_HOME` 仅改变状态目录，不隔离客户端配置。

`--json` 输出单个 `{version, ok, data}` 或 `{version, ok, error, next?}`，进度写入标准错误。`--json`、`--no-input` 或无终端时均不交互；缺少确认直接失败，检查影响后按需加 `--confirm`。退出码：`0` 成功、`1` 操作失败、`2` 参数不合法、`3` 需要授权、`4` 需要确认、`5` 服务不可用、`6` 状态冲突、`130` 用户取消。

## 与管理页的对应关系

每个 CLI 处理函数只能调用声明的 `ops`。新增管理路由必须登记操作、输入、风险、客户端或供应商能力来源，并补充 Portal 与本机控制路径的对照用例。旧 HTTP 兼容路由不直接导出；VS Code 原生密钥仍由用户填写，模型写入使用 `clients connect vscode` 的限时计划。

图表对应同口径的 JSON 时间序列；复制地址、配置或日志对应 `clients api`、`clients vscode-models` 和 `logs summary` 的文本或 JSON。折叠、焦点、滚动、悬停及纯布局切换不改变业务状态，不设置专门命令。窗口与托盘行为在桌面端另行验收。
