# 本机部署、验收与回滚

适用于从独立 `rockfox-camp-cli` 候选包安装 Rockfox Camp。使用 `npm run pack:cli` 制作归档，详见 [CI 与发布规范](ci-and-release.md)。持久服务必须使用固定安装路径，不能依赖源码工作树、临时目录或其他应用的 Node。桌面应用内置同一份服务，无需另装 CLI。

## 安装前

| 项目 | macOS | Windows |
|---|---|---|
| 运行时 | 独立 Node.js ≥ 22.12.0、npm | 独立 Node.js ≥ 22.12.0、npm |
| GitHub | `gh` 在 PATH 中，使用获授权的主机与账户 | 同左 |
| 智谱 GLM | 智谱 API Key，不需要 `gh` 或 Broker 授权 | 同左 |
| Agnes | Agnes API Key，保存在当前用户的钥匙串 | Agnes API Key，保存在当前用户的 Windows 凭据管理器 |
| M365 | 不支持；`M365_PROVIDER_DISABLED` 是预期结果 | 实验性支持，需官方 MSAL Native Broker、交互登录和组织要求的设备合规 |
| 默认状态目录 | `~/Library/Application Support/Rockfox/Camp/State` | `%LOCALAPPDATA%\Rockfox\Camp\State` |
| 登录启动 | 当前用户 LaunchAgent | 当前用户计划任务 |

Linux 客户端适配为实验性支持。使用 Node.js ≥ 22.12、`gh` 和当前用户图形会话；默认状态目录为 `~/.local/share/Rockfox/Camp/State`，也可用 `ROCKFOX_CAMP_HOME` 指定私有持久目录。VS Code 使用 `${XDG_CONFIG_HOME:-$HOME/.config}/Code/User/chatLanguageModels.json`。不支持 M365 Broker。

1. 从可信渠道取得对应版本的安装包和发布方提供的 SHA-256。升级已有服务时先看[升级与回滚](#升级与回滚)。
2. 确认预期端口（默认 `18189`）没有被另一个网关占用。使用当前用户的私有目录，macOS 检查目录 `0700` 和敏感文件 `0600`，Windows 检查实际 ACL。
3. **首次启动前也要检查已有客户端。** `serve` 会在启动和定时刷新时发现账户，目录变化可能改写受管 Codex 模型文件或匹配的 VS Code 单端点模型组。先私下备份这些文件。`ROCKFOX_CAMP_HOME` 只改网关状态目录，不隔离 `gh`、Broker 或客户端配置。

## 设置路径并校验安装包

按平台选择一段命令，将 `ARCHIVE` 设为安装包的绝对路径。状态目录更名不自动读取原目录；从旧品牌版本切换前，参见[命名改造与回退](camp-naming.md)。

**macOS（终端）**

```sh
ARCHIVE='/absolute/path/rockfox-camp-cli-X.Y.Z.tgz'
export ROCKFOX_CAMP_HOME="${ROCKFOX_CAMP_HOME:-$HOME/Library/Application Support/Rockfox/Camp/State}"
APP="$HOME/Library/Application Support/Rockfox/Camp/CLI"
CLI="$APP/node_modules/rockfox-camp-cli/cli.mjs"
shasum -a 256 "$ARCHIVE"
```

**Windows（PowerShell）**

```powershell
$ARCHIVE = 'C:\packages\rockfox-camp-cli-X.Y.Z.tgz'
if (-not $env:ROCKFOX_CAMP_HOME) {
    $env:ROCKFOX_CAMP_HOME = Join-Path $env:LOCALAPPDATA 'Rockfox\Camp\State'
}
$APP = Join-Path $env:LOCALAPPDATA 'Rockfox\Camp\CLI'
$CLI = Join-Path $APP 'node_modules\rockfox-camp-cli\cli.mjs'
Get-FileHash -Algorithm SHA256 -LiteralPath $ARCHIVE
```

## 安装与启动

**摘要不匹配就停止。** 一致后在同一终端逐条执行以下命令，两平台通用。每一步成功后再继续，不跳过 npm 的原生依赖安装脚本。`init` 创建或复用私有 `proxy.key`，它不是上游令牌。遇到密钥格式错误时先核对目录，不要直接删除或重建。

```sh
npm install --prefix "$APP" "$ARCHIVE"
node "$CLI" init
node "$CLI" serve --port 18189
```

打开启动输出中的 `http://127.0.0.1:18189/admin`，在「供应商连接」核对账户。已有可用账户无需登录。缺少账户时选择「添加账户」，或在另一个终端重新设置上面的路径变量后执行对应命令，**不用重复安装**。

| 需要的身份 | 命令 |
|---|---|
| GitHub | `node "$CLI" login-github --provider github-personal`，按实际目标替换为 `github-emu`、`microsoft-ghe` 或 `msft-ghe` |
| M365，仅 Windows | `node "$CLI" login-m365`，在系统 Broker 中完成登录 |
| 智谱 GLM | 在「添加账户 → 智谱 GLM」粘贴 API Key，或按 [CLI 手册](cli.md#供应商与账户)运行 `node "$CLI" accounts login --provider zhipu` |
| Agnes | `node "$CLI" accounts login --provider agnes`，按提示粘贴 API Key（不回显） |

智谱密钥通过本机私有文件 `zhipu-accounts.json` 保存，不随服务升级备份复制。内置目录不验证上游权限。编程套餐请在[官方指定工具](https://docs.bigmodel.cn/cn/coding-plan/tool/others)内验证；如其他供应商导致统一目录不完整，在客户端接入中明确选择智谱账户即可。

**添加 Agnes**：在[开发者控制台](https://platform.agnes-ai.com/)的「API Key」页面创建密钥。进入 Camp「供应商连接 → 添加账户 → Agnes」，粘贴密钥并点「验证并保存」。看到目录中的模型数量后，可按需单独测试推理。客户端仍使用本机网关密钥，不填 Agnes 密钥。参考[官方快速开始](https://www.agnes-ai.com/zh-Hans/docs/quickstart)。

每次添加生成一个独立的本机账户 ID。轮换密钥用「更多 → 更新认证」，验证失败保留原密钥。「删除账户」会移除本机凭据和目录缓存，不会撤销平台密钥。服务备份中的 `agnes-accounts.json` 只含绑定信息；换机、迁移状态目录或系统凭据丢失后，需要重新提供密钥。系统凭据库不可用时不会改用明文文件。

**Codex 使用 Agnes**：通过「客户端接入」配置的 Codex 桌面版和 CLI 仍用 HTTP Responses。Camp 在本机将该路由转为 Agnes Chat Completions，工具仍由 Codex 执行。旧共享密钥不会触发转换。请在「请求诊断 → 全部结果」打开对应请求，核对「上游协议」。控制台的模型测试走原生接口，不能代替 Codex 验收。

这条路由不代办内置网页搜索。可选搜索会在请求详情标明「已停用」，不会把仅缓存搜索改成实时联网。强制搜索会返回 `WEB_SEARCH_UNAVAILABLE`，请改用提供原生网页搜索的模型。遇到旧会话引用或不完整的工具历史时请新建会话；Camp 不保存对话、不自动重发。

若已出现文字但提示 `upstream_error`，该轮回复不完整。先在请求详情核对「上游结束原因」「结束标记 [DONE]」和「流式解析异常」。用量统计包不算结束信号，未读到结束标记也不代表上游一定没有发送。无需连续重发同一条消息。

**账户操作会影响本机。** 选定 GitHub 或 M365 或点击对应账户的「更新认证」即启动授权。GitHub 流程尝试先复制一次性代码，再打开验证页；EMU 使用注册表中的 Microsoft 企业 SSO 入口，Personal 使用普通设备验证页。自动复制失败可手动复制。验证页打开不代表授权成功，完成后核对主机、账户和实际目录。确认「删除账户」会让本机 `gh` 退出指定主机上的该账户，可能影响共用该登录的工具；M365 移除的是网关绑定，智谱只移除本机保存的对应密钥。

不要把一次性代码、剪贴板内容、密钥、账户绑定、完整配置或备份粘贴到工单、聊天或仓库。组织策略拒绝时先确认授权，不要自动改用其他身份。

## 验收

在第二个终端使用**同一状态目录、安装入口和端口**。若更改端口，服务、CLI 的 `--port`、健康检查及客户端地址都要同步调整。

| 层次 | 操作 | 通过条件 |
|---|---|---|
| 服务 | 查看启动输出、系统信息和本机监听地址；用本机密钥请求 `GET /health` | 仅监听 `127.0.0.1`，返回 `status: ok` 和支持的供应商。只证明网关可达 |
| 目录 | 运行下方 `models`，核对账户、原始 ID、`supported_endpoints`、`partial`、`errors`、`stale`、`has_more` 和 `snapshot_version` | `models` 只展示一页。需要翻页时按 `last_id` 传 `after_id`，各页版本一致并核齐预期账户后再用于配置；目录可读不能替代推理 |
| 推理 | 经授权后用合成输入运行 `smoke`，会实际访问上游、可能消耗额度 | 返回 `outcome: success`，请求诊断中账户、协议、模型和终态相符。CLI `smoke` 只验证非流式文本 |
| 客户端 | 选用目标模型，新建本机会话并发送无敏感信息的短消息 | 客户端收到有效结果，按时间、账户、模型和请求 ID 核对终态；流式还需完整结束 |

macOS 可用 [README 中的鉴权健康检查](../README.md#daily-operations-and-upgrades)。Windows PowerShell 示例只输出健康结果：

```powershell
$KeyPath = Join-Path $env:ROCKFOX_CAMP_HOME 'proxy.key'
Invoke-RestMethod -Uri 'http://127.0.0.1:18189/health' -TimeoutSec 10 -Headers @{
    'x-api-key' = (Get-Content -Raw -LiteralPath $KeyPath).Trim()
}
```

示例以 GitHub Personal 为目标，替换 `ACCOUNT`、`MODEL_ID` 和协议后再运行。`--wire` 可选 `responses`、`messages`、`chat`。M365 的 `--account` 使用本地不透明 ID，不是 Broker 绑定标识。

```sh
node "$CLI" models --provider github-personal --account ACCOUNT --port 18189
node "$CLI" smoke --provider github-personal --account ACCOUNT --model MODEL_ID --wire responses --port 18189
```

### 我的客户端与安装

在「客户端接入 → 添加客户端」搜索名称、发布方或命令（如 `agy`）。选择后核对摘要，点「一键接入」即可按需安装、自动备份、配置并启动。默认使用统一 Gateway；在「高级配置」可指定供应商及账户或取消启动。切换现有网关、重启运行中的应用须额外确认。未能确认安装位置、无写入权限或平台不支持时，按官方指引安装并重新检测。

**VS Code Copilot**：先在 VS Code 确认扩展已启用。Camp 会查找内置扩展和默认用户扩展，但无法据此确认启用状态。首次接入时在 VS Code 运行 `Chat: Manage Language Models` → `Add Models` → `Custom Endpoint`，建 `Rockfox Camp` 组，按指引选择 API 类型并在原生密码框填写 `vscode.key` 的内容。回到 Camp 点「一键写入模型并接入」；Camp 备份 `chatLanguageModels.json`，更新目标组，保留密钥引用和其他组。已有目标组不必重建。仅在非标准配置目录等情况下使用手动复制和「仅检测已有配置」。检测不验证密钥或发起推理。

**Dev 与正式版切换**：两版网关的账户和密钥独立，但配置同一用户的客户端。请在要使用的版本中重新配置，确认切换；退出 Dev 不会自动恢复。若 VS Code 的同一模型组原本连接另一网关，在 `Chat: Manage Language Models` 中点该组的齿轮，用目标版本的 `vscode.key` 更新 API Key，再回到 Camp 确认写入模型。详见[开发版并行运行](ci-and-release.md#与正式版并行运行)。

首次打开控制台时，将明确指向当前网关的配置和已保存的 Antigravity 选择导入 `client-hub.json`。此后配置成功或检测到手动配置后才会加入「我的客户端」。从列表直接启动、打开已有应用或新建 CLI 会话；「更多」提供详情、诊断、备份恢复及移除。移除只移除列表项，**不会卸载、停用同步、撤销授权或删除备份**。不要删除此文件来清空列表，否则下次将重新执行迁移。

**自动安装（macOS ARM64）**：`agy` 从 Google 官方存储下载，校验发布清单的 SHA-512 和 Google 签名后写入 `~/.local/bin/agy`，不修改 shell 启动文件。桌面应用使用[固定发行版本](../clientInstaller.mjs)，从厂商域名下载并核对 SHA-256、应用标识、发布者、版本及 Gatekeeper，安装到 `/Applications`。桌面摘要参考 Homebrew Cask 元数据，不要求安装 Homebrew。安装失败时不跳过校验、不提权、不覆盖已有安装。可以关闭抽屉，在列表上方查看进度；服务中断后不重复执行未完成的写入和启动步骤。

**自动安装（Windows x64 / ARM64）**：VS Code、Antigravity App 使用校验过摘要和发布者的用户级安装包。`agy` 校验官方清单和 Google 签名后放入 `%LOCALAPPDATA%\agy\bin`。ChatGPT / Codex 桌面版仍通过 Microsoft Store 安装。

**Claude Desktop**：在 Camp 点「一键接入」。Windows 上 Camp 自动下载并校验 [Claude Setup](https://support.claude.com/en/articles/12622703-deploy-claude-desktop-for-windows) 的摘要和 Anthropic 签名。请按官方安装窗口提示授权，或在可选时选择不安装 Cowork。安装后 Camp 会核对安装身份和版本，继续配置。未通过复检时不写配置。若安装器已经打开第三方窗口，请先保存工作，再在客户端列表确认「重启」。普通 Claude 和第三方实例可以同时存在；Camp 只管理连接网关的第三方实例。看到 **Welcome to Claude** 并提示使用自定义网关后，选择 **Continue**。关闭窗口可能只隐藏到托盘；需要重新加载时，点「更多 → 重启」并确认。

[Claude 的自动发现](https://claude.com/docs/third-party/claude-desktop/gateway#models)会隐藏无法识别为 Claude 的 ID。路由包含 Agnes 等其他 Messages 模型时，Camp 会将全部兼容模型的真实 ID 写入 `inferenceModels`，不改名。显式列表超过 200 项时请选择单个账户；列表变化后点「配置」复核并更新。能写入列表不代表 Claude Desktop 的所有功能都能使用这些模型。

**提示 “Couldn’t sign in to Gateway”**：先看 Camp「请求诊断」对应的 `Messages` 请求。若已标为 Claude 且失败在上游，说明本机认证已通过；[Agnes 的 403](https://wiki.agnes-ai.com/zh-Hans/docs/code) 可能与模型权限或请求策略有关，不必先重填密钥。Claude 会先检查列表第一项。Camp 配置时优先把首个 Agnes 账户中可用的[官方推荐模型](https://wiki.agnes-ai.com/zh-Hans/docs/cid4) `agnes-3.0-flash` 放在最前，保留其他选项，不会自动重试失败请求。已有列表可从「配置」核对首项，再确认更新并重启。

**Codex CLI** 独立于桌面版。Windows、macOS 和 Linux 的 x64 / ARM64 均安装固定版本、校验 SHA-256 的[官方完整包](https://github.com/openai/codex/releases/tag/rust-v0.179.0)，保留 `codex-package.json`、执行服务和资源目录。Windows 安装在 `%LOCALAPPDATA%\codex`；其他系统在 `~/.local/lib` 保存包，通过 `~/.local/bin/codex` 符号链接启动。与桌面版共用配置，每次新建独立终端。旧单文件安装缺失包清单时，若 `codex --help` 提供 `--no-daemon`，Camp 用该参数启动内嵌服务，不重装、不覆盖文件。

**其他平台**：Linux x64 的 `agy` 自动安装要求官方 `linux_amd64.json`、受信地址、固定版本与 SHA-512 全部匹配，并校验 ELF 架构；清单变化时先走官方指引。Linux 桌面程序由用户从官方渠道安装。无法确认发布者、位置、版本或权限时不代为启动。详见[平台矩阵](client-hub.md#当前交付范围)。

**Windows Store 版 ChatGPT / Codex**：一键接入默认通过系统注册入口启动已确认未运行的应用。已运行时，「打开」只聚焦已核验窗口；配置变更需要重启时，先确认，再正常退出并重新启动，不强制结束。如果无法确认运行状态或窗口，仍可保存配置。后台会显示具体原因和「重新检测运行状态」；可从 Windows 开始菜单打开应用，或保存工作后在应用中正常退出，再重新启动。详见[桌面端共同验收标准](client-hub.md#macos-与-windows-桌面端共同验收标准)。

手动指定的 Codex 模型目录不自动同步，可在「检查并修复」中预览改用网关管理的目录。VS Code 的「查看详情」逐项列出与当前模型目录不兼容的配置，不会自动删除它们。

**升级调用归属**：老配置继续可用，不在升级时重写。要启用分客户端统计，请在「更多 → 检查并修复」核对原账户与模型，确认后为 Codex、Claude 写入各自专用密钥。`serve` 在私有状态目录生成 `vscode.key`；仅在 VS Code 原生密钥框使用其内容，不写入 JSON。不要在多个客户端复用。主密钥变更后需重新配置这些客户端。Antigravity 使用独立授权，无需填入上述密钥。移除列表项不会撤销密钥。

**修改已有配置**：先保存工作并独立备份。在「配置」或「检查并修复」中核对接入摘要，需要时展开「高级配置」查看差异或取消启动。重启需额外确认；出现 `CONFIG_FILE_CHANGED_SINCE_PREVIEW` 时重新核对差异。CLI `configure-codex` / `configure-claude` 写入后仍会尝试重启。以下 `BASE` 表示 `http://127.0.0.1:18189/providers/{provider}/accounts/{account}`，使用该账户目录中的原始模型 ID。

| 客户端 | 接入方式 |
|---|---|
| ChatGPT / Codex | 选择供应商，系统保留兼容的默认模型或在预览中给出替代模型；自动配置 HTTP Responses |
| Codex CLI | 与桌面版共用 HTTP Responses 配置，主操作为「新建会话」 |
| Claude Desktop | 选择供应商，系统自动准备独立第三方配置，模型在 Claude Desktop 内选择 |
| VS Code Copilot | 原生 Custom Endpoint，按协议填完整 URL，如 `BASE/v1/responses` 或 `BASE/claude/v1/messages`；只用原生 Secret Storage 保存本机密钥 |
| Google Antigravity App | 官方 App 2.15.0+。选择路由后「一键接入」；若 App 正在运行，请保存工作并确认重启。Linux 先手动退出。退出失败时不会强制结束进程 |
| Google Antigravity CLI | Windows x64 / ARM64、macOS ARM64 或 Linux x64 的 `agy` 1.2.15+。快捷启动需要支持 `--no-server` 的版本和图形终端。每次打开独立会话，不关闭已有终端 |

Antigravity 使用 [Enterprise Gateway 的 `openai` 协议](https://docs.cloud.google.com/gemini/enterprise/docs/ai-developer-tools/connect-enterprise-gateway)，可选择支持 Chat Completions 的模型，包括 [Agnes 3.0 Flash](https://wiki.agnes-ai.com/zh-Hans/docs/agnes-30-flash)。明确禁用流式或工具调用的模型不可选。新配置默认使用「统一 Gateway」，按 `供应商/账户/原始模型ID` 区分同名模型，不展示默认别名。也可明确指定账户并使用原始 ID。若统一目录不完整，先刷新或手动指定健康账户，不自动回退。两种模式均需要 OpenSSL。不要把 `BASE` 或 `proxy.key` 填入 Google 个人密钥设置。网关模式与 Google 登录互斥，遇到托管冲突请联系管理员。后台不会代为退出 Google 登录。

Antigravity 的「详情」显示各自的配置路径和目标。「仅保存」在 Rockfox 状态目录分别写入 `antigravity-app.json` 和 `antigravity-cli.json`，只保存供应商、账户和可选的模型 ID。替换前创建带时间戳的独立备份；「备份恢复」也能预览和恢复旧版 `.bak`。恢复不会重启客户端或修改 Google 设置。已配置后打开「配置」，不改选择即可「启动 App」「重启 App」或「新建会话」。打开抽屉不会自动启动或重启。也可使用[手动启动命令](../README.md#google-antigravity-app-and-cli)，沿用服务的 `ROCKFOX_CAMP_HOME`。桌面版启动后可关闭启动终端，交互式 CLI 保留自己的终端。

**首次升级注意：** 旧版本启动的 App 可能仍和 LaunchAgent 同属一个进程组，旧的临时地址也无法复用。升级前请先保存工作、正常退出旧 App，更新服务后从 Rockfox 重新启动一次。此后 App 独立运行，关闭客户端不会停止 HTTPS 入口。保持网关状态目录和 HTTP 端口不变，服务重启后即可复用原来的 HTTPS 地址和授权。中断的请求不会自动重放，待服务恢复后重试即可。

首次使用时网关在 `antigravity-https-<HTTP端口>/` 创建私有身份文件和一年有效的本机证书。此目录含私钥和授权，必须随状态私下备份，不能上传或设置系统信任。若日志提示 `ANTIGRAVITY_PORT_BUSY`，释放原 HTTPS 端口后重启服务，不能静默改端口。证书到期或需要撤销旧授权时，运行 `node "$CLI" rotate-antigravity --port 18189 --confirm`。此操作会在原端口换证并撤销全部 Antigravity 密钥，需从 Rockfox 重新启动相应客户端，不影响其他客户端或网关主密钥。

验收时分别在 App 和 CLI 选择目标模型，新建会话并核对实际回复、诊断中的供应商、账户、模型与终态。重启网关后用原客户端再次请求，确认进程和所选账户不变。命令生成或模型可见不代表推理成功。

若选统一入口，OpenAI 基础地址使用 `http://127.0.0.1:18189/v1`，模型改用 `供应商/账户/原始模型ID`。不要把完整 ID 与固定账户地址混用。

**管理 API 兼容变化**：`POST /admin/api/configure` 必须回传 `/admin/api/configure/preview` 的完整 `expectedHashes`（含目标与目录摘要 `selection`）。省略 `restart` 不重启；只有显式 `true` 才请求重启。恢复必须回传预览的 `currentHash` 和 `backupHash`，参数名分别为 `expectedCurrentHash`、`expectedBackupHash`。冲突返回 409，重新预览后再决定。CLI 参数不变。

## 工作台与后台重启

工作台始终使用当前后台提供的版本。后台重启、升级或回退后，即使端口和版本号没变，工作台检测到新实例也会自动重新加载。浏览器在管理请求、前台定时刷新（每 30 秒）或页面重新可见时检查；桌面应用通过本机监视器重新核实服务，不会自行启动已停止的服务。短暂断网或会话过期但后台没换时，不必重载。

重新加载会丢弃未提交的输入，取消旧页面的在途请求，不会自动重新提交安装、写入或推理。已完成的操作不会撤销；若提交时连接中断，先查看任务和实际结果，再决定是否重试。

## 登录启动

### 独立候选包的运行目录

`rockfox-camp-cli` 和桌面应用首次明确启动服务时，先验证已有实例；如需新建，则按用户及实际状态目录取得启动锁，复核端口，再将独立 Node、公共载荷及 Windows 生产依赖保存到版本目录。新副本只复制本机架构的 MSAL 原生库，不改已有副本或 npm 安装目录。Windows 根目录为 `%LOCALAPPDATA%\Rockfox\Camp\Server\<目录标识>`，macOS 为 `~/Library/Application Support/Rockfox/Camp/Server/<目录标识>`。这是可执行文件目录，不存储网关密钥、账户或客户端配置。首次运行需要额外磁盘空间；单独卸载 CLI 或 App 不删除它。

`current` 是指向 `versions` 中已选版本的目录联接或符号链接。固定入口使用 `current` 下的 `node.exe`（macOS 为 `node`）和 `packages/bootstrap/launcher.mjs`；加 `--check` 仅复核绑定、端口及内容摘要，不启动服务。`start` 未指定端口时使用已保存的端口；遇到不同端口、目录身份错误、内容损坏或不兼容状态，先核对服务和安装目录，不删除私人数据、不自动降级。前台 `serve` 仍由当前终端管理。此机制不会自行修改原有计划任务或 LaunchAgent。

已托管的服务由[版本切换命令](cli.md#切换已托管的服务版本)升级和回退。先验证新目录，按实例安全停机，然后在原状态目录的 `service-backups/<备份 ID>/` 下私下保存本地密钥、账户绑定、接入选择、用量及对应端口的 HTTPS 身份。该目录含敏感数据，切勿上传。

候选服务通过仅限本次启动的内部请求核验健康、工作台和完整模型目录。激活前，普通 HTTP 请求和已恢复的 Antigravity HTTPS 入口均返回 `503 SERVER_NOT_READY`，不启动刷新循环；预检通过后超过 60 秒未确认则自行关闭。校验只读取客户端列表和任务，不提前创建列表或恢复中断的任务；Codex 和 VS Code 只预演同步，不写客户端文件。激活失败恢复原目录入口并重新启动原服务，不重放用户请求。

预检期间不保存新发现的 GitHub 账户分类、不迁移默认账户，也不覆盖现有目录缓存。Windows 上从未绑定 Microsoft 365 不妨碍只用 GitHub 的用户升级；若当前进程或已有目录缓存中之前可见的账户未经确认消失，统一目录仍标为不完整，不能据此激活候选或覆盖受管配置。

异常断电后若发现 `switch-back` 残留，先核实没有运行中的实例，并检查 `current` 和 `switch-back` 指向的本机版本、端口和状态目录。不要覆盖未知目标；仅在原版本核验无误后恢复原目录链接。用户数据不会随版本切换自动倒回；仅在确认损坏且状态格式兼容时，从私有备份恢复必要文件并保留原权限。

### 设置登录启动

从旧品牌版本切换时，先按[切换方案](camp-naming.md#旧服务交接)备份。桌面更新可交接已核实的旧服务和原先开启的登录启动项，不迁移旧数据。单独安装 CLI 仍须自行停用旧登录项、正常停止旧服务。遇到未知占用者不强停、不换端口。

1. 如正在运行前台 `serve`，先在原终端按 `Ctrl+C`。从安装版桌面应用启动本机服务，或用下面的 `setup` 创建独立服务副本。只安装软件不会启用登录启动。
2. 在「系统信息 → 后台服务」查看当前是否运行，点击「登录时自动启动」。在**本机系统弹窗**中确认；取消、超时或无法弹窗都不会写入。看到开关变为「已开启」才表示已登记。关闭仅影响下次登录，不停止当前服务，也不改变系统菜单。
3. 「打开目录」只打开本机服务的数据目录，不读取或复制密钥。展开「高级信息」可核对启动方式、任务名或标签、端口、数据和运行目录。显示「未核验」时先核对用户、目录和权限，再点「重新检测」，不要覆盖同名未知项。

```sh
node "$CLI" setup
node "$CLI" service startup --json
node "$CLI" service startup --set on
```

全局安装时把 `node "$CLI"` 换成 `rockfox-camp`。关闭使用 `service startup --set off`；非交互写入需要 `--confirm`。CLI 及内置桌面设置在本机确认，不需要网页弹窗。`service startup --json` 只读，不输出任务 XML、私有路径或账户。`kind` 为 `none`（未登记）、`managed`（已核验）或 `unverified`（无法安全确认）。`enabled` 代表启动项开关，不是进程状态。

**Windows** 在任务计划程序库根目录登记 `Rockfox Camp Server`。使用当前用户、交互式登录和普通权限，唯一动作是调用 `current\start-camp-server.vbs`，不接收外部 Node 或脚本参数。禁用后保留已核验的任务。参见 [Windows 专项实践](windows-m365-best-practices.md)。

**macOS** 在 `~/Library/LaunchAgents/com.rockfox.camp.server.plist` 登记当前用户的 LaunchAgent，指向 `current/node` 和 `current/packages/bootstrap/launcher.mjs`。登录加载，异常退出才重启；关闭只移除已核验的登记文件。文件登记不代表当前已加载，也不覆盖系统禁用策略。

**重新登录后又提示「服务端口已被占用」**：旧网关若由 `com.kosmos.copilot-llm-proxy` 直接运行 `cli.mjs serve`，不属于可自动交接的托管服务。仅停止当前任务不能防止下次登录重新加载。先核对监听进程、用户和登录项的实际启动命令，确认是自己的空闲旧服务后再正常停止并停用其自启。需要沿用登录启动时，在「桌面设置 → 登录时」开启新版「启动本机服务」。下次登录后到「桌面设置 → 本机服务」核对运行版本，在「系统信息 → 后台服务 → 高级信息」核对端口。不要按端口强停进程、删除旧数据或同时启用两套服务。

### 桌面设置

**Windows 一键安装（开发版，尚未随 `v0.1.5` 发布）**：双击对应架构的 EXE，安装程序自动按当前用户安装，只显示进度。首次使用默认位置，重装或升级沿用已有位置。成功后安装窗口自动关闭并打开 Camp，无需选择目录或点击「完成」，不会重启 Windows。系统安全提示仍由 Windows 决定。应用内更新仍需先点一次「重启并更新」。

从工作台左侧边栏「桌面应用 → 桌面设置 / 检查更新」、Windows 托盘右键菜单、macOS 菜单栏或离线页打开「桌面设置」。macOS 在沉浸式顶栏左侧保留系统红绿灯，Windows 右上角的「…」可打开托盘菜单。拖动顶栏空白处移动窗口，双击可最大化或还原。首次关闭窗口时会提示入口位置（macOS 顶部菜单栏 / Windows 右下角系统托盘）；确认后关闭窗口只会隐藏工作台（macOS 同步从程序坞移除，仅保留在菜单栏），可从菜单栏或托盘重新打开；要退出 App，选择「退出桌面应用」，不会停止本机服务。

**更新桌面应用**：`v0.1.2` 及更早版本需先从 [GitHub Releases](https://github.com/Yanhu007/rockfox-camp/releases/latest) 手动安装一次新版。之后在系统菜单选「检查应用更新…」，或到「版本更新 → 检查更新」。检查、下载和「稍后提醒」不会停服。自 `v0.1.5` 起，点「重启并更新」即可一起更新应用和托管服务，无需再手动切换。运行中的服务会短暂中断；原本停止的保持停止。版本过渡和失败处理见[更新与恢复](release-and-updates.md#用户如何更新)。

**手动切换本机服务版本**：手动安装新版桌面包后，如果兼容的旧版托管服务仍在运行，可以确认升级，也可以选「暂不升级，打开工作台」继续使用当前实例。以后可到「桌面设置 → 本机服务」预览和确认切换。切换会短暂停止模型接入；忙时请稍后再试。需要回到上一兼容服务时选「预览回退」，不要运行旧安装包覆盖新版服务。

**启动本机服务**控制下次登录后能否直接调用模型，**显示系统菜单**仅启动带 `--menu-only` 的桌面应用，不弹出工作台，也不代为开启服务。两项都不会在安装时自动打开。调试版不登记临时应用路径。卸载桌面应用前可单独关闭菜单自启，保留 CLI 和服务。

应用自带 Node，不要求安装 npm。设置页可重新检测依赖、切换或回退已托管版本、按实例停止服务，并在停机时[修复服务副本](cli.md#诊断与修复)。Windows 加载 Broker 模块不代表登录成功；macOS 按现有策略不启用 Microsoft 365。工作台不能调用原生设置接口或变更系统菜单；只有上文限定的服务登录开关可在工作台发起，经独立系统弹窗确认后生效。

操作预览默认聚焦「取消」。按 Esc 取消并返回原操作，或用 Tab 移到「确认执行」。一旦开始执行，不能用 Esc 撤回；请等待结果后再操作。

## 常见故障

| 现象 | 先检查 |
|---|---|
| `401 INVALID_LOCAL_KEY` | 客户端指向的端口、状态目录和原生密钥引用。不要先更换上游账户 |
| `403` | 看 `phase` 和错误码，区分本机来源校验、账户权限和组织策略 |
| `429` | `GATEWAY_BUSY` 检查本机并发；`UPSTREAM_REJECTED` 检查上游限流或配额 |
| 终端有账户，持久服务却显示空列表 | 比较服务与终端的用户、PATH、`gh` 路径及版本。旧版 `gh` 不认识 `--no-refresh` 时网关会重试；先查主机级 `hostError`，不要直接删除账户 |
| 模型缺失、刷新后仍是旧结果 | 检查 `refresh.ok`、`lastSuccessAt`、`lastAttemptAt` 和错误。标明部分或陈旧的目录会阻止相关写入；账户异常消失却可能未标明部分。若受管目录意外缩小，停止该同步实例，核对原文件和预期账户后再恢复 |
| 长期趋势与账单不一致 | 汇总在读取时增量处理近期日志，轮转前未读取的历史可能缺失。旧版累计可能重复；清空会保留设置和清理时间，不重放清理前记录，不删除 `gateway.log` |
| `AUDIT_WRITE_FAILED` | 查看进程标准错误，检查状态目录权限及磁盘空间；恢复写入后重启并确认新终态已落盘 |

## 升级与回滚

1. **升级前**记录旧版本、安装路径、端口、运行方式和上一个可用安装包。停止该实例，私下备份账户状态、密钥及受影响的客户端文件，保留原权限。
2. **升级**核对新包摘要，沿用相同前缀执行对应的 `npm install --prefix`，恢复启动并逐层验收。不要为更新代码重新登录、轮换密钥或覆盖用户偏好。
3. **回滚**若启动、目标推理或客户端验收失败，停止新实例，将旧包安装回原前缀。先核对状态格式兼容性；仅在必要时按迁移说明恢复对应备份。重新启动并复验。
4. **客户端单独恢复**：关闭相关客户端。后台「备份恢复」核对当前文件与备份版本后先备份，再恢复 Codex 的受管选择（需要时补回生成的供应商段），或切换 Claude 已存在的配置项。不恢复配套模型目录或 profile 文件。不能识别的格式请手动核对，不要整文件覆盖其他编辑。VS Code 只手动恢复受影响的模型组。
5. **长期趋势回滚**：新版 `usage-daily.json` 使用 v2 增量游标。降级前单独保留此文件；不要用旧版读写新版汇总，避免重放日志或丢失清理边界。
