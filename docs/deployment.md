# 本机部署、验收与回滚

适用于从独立 `.tgz` 安装 Rockfox Camp。需要制作包时先看 [CI 与发布规范](ci-and-release.md)。持久服务必须使用固定安装路径，不能依赖源码工作树、临时目录或其他应用的 Node。

## 安装前

| 项目 | macOS | Windows |
|---|---|---|
| 运行时 | 独立 Node.js ≥ 22.12.0、npm | 独立 Node.js ≥ 22.12.0、npm |
| GitHub | `gh` 在 PATH 中，使用获授权的主机与账户 | 同左 |
| M365 | 不支持；`M365_PROVIDER_DISABLED` 是预期结果 | 实验性支持，需官方 MSAL Native Broker、交互登录和组织要求的设备合规 |
| 默认状态目录 | `~/Library/Application Support/copilot-llm-proxy` | `%APPDATA%\copilot-llm-proxy` |
| 登录启动 | 当前用户 LaunchAgent | 当前用户计划任务 |

Linux 客户端适配为实验性支持。使用 Node.js ≥ 22.12、`gh` 和当前用户图形会话；新部署建议显式设置 `COPILOT_PROXY_HOME` 为私有持久目录，升级时不要改变已有目录。VS Code 使用 `${XDG_CONFIG_HOME:-$HOME/.config}/Code/User/chatLanguageModels.json`。不支持 M365 Broker。

1. 从可信渠道取得对应版本的安装包和发布方提供的 SHA-256。升级已有服务时先看[升级与回滚](#升级与回滚)。
2. 确认预期端口（默认 `18189`）没有被另一个网关占用。使用当前用户的私有目录，macOS 检查目录 `0700` 和敏感文件 `0600`，Windows 检查实际 ACL。
3. **首次启动前也要检查已有客户端。** `serve` 会在启动和定时刷新时发现账户，目录变化可能改写受管 Codex 模型文件或匹配的 VS Code 单端点模型组。先私下备份这些文件。`COPILOT_PROXY_HOME` 只改网关状态目录，不隔离 `gh`、Broker 或客户端配置。

## 设置路径并校验安装包

按平台选择一段命令，将 `ARCHIVE` 设为安装包的绝对路径。若已设置 `COPILOT_PROXY_HOME`，确认它指向原有状态目录。

**macOS（终端）**

```sh
ARCHIVE='/absolute/path/rockfox-camp-X.Y.Z.tgz'
export COPILOT_PROXY_HOME="${COPILOT_PROXY_HOME:-$HOME/Library/Application Support/copilot-llm-proxy}"
APP="$COPILOT_PROXY_HOME/app"
CLI="$APP/node_modules/rockfox-camp/cli.mjs"
shasum -a 256 "$ARCHIVE"
```

**Windows（PowerShell）**

```powershell
$ARCHIVE = 'C:\packages\rockfox-camp-X.Y.Z.tgz'
if (-not $env:COPILOT_PROXY_HOME) {
    $env:COPILOT_PROXY_HOME = Join-Path $env:APPDATA 'copilot-llm-proxy'
}
$APP = Join-Path $env:COPILOT_PROXY_HOME 'app'
$CLI = Join-Path $APP 'node_modules\rockfox-camp\cli.mjs'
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

**账户操作会影响本机。** 选定供应商或点击「更新认证」即启动授权。GitHub 流程尝试先复制一次性代码，再打开验证页；EMU 使用注册表中的 Microsoft 企业 SSO 入口，Personal 使用普通设备验证页。自动复制失败可手动复制。验证页打开不代表授权成功，完成后核对主机、账户和实际目录。确认「删除账户」会让本机 `gh` 退出指定主机上的该账户，可能影响共用该登录的工具；M365 移除的是网关绑定。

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
$KeyPath = Join-Path $env:COPILOT_PROXY_HOME 'proxy.key'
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

VS Code 需要手动完成接入。选择供应商后，按指引在 VS Code 添加 `Custom Endpoint`，在密码框填写 `vscode.key` 的文件内容。复制整组模型配置，只替换该组的 `models` 数组，保留 VS Code 生成的密钥引用和其他分组。保存后回到 Rockfox 点「完成并检测」。检测只确认所选路由存在兼容配置，不验证密钥或发起推理。

首次打开控制台时，将明确指向当前网关的配置和已保存的 Antigravity 选择导入 `client-hub.json`。此后配置成功或检测到手动配置后才会加入「我的客户端」。从列表直接启动、打开已有应用或新建 CLI 会话；「更多」提供详情、诊断、备份恢复及移除。移除只移除列表项，**不会卸载、停用同步、撤销授权或删除备份**。不要删除此文件来清空列表，否则下次将重新执行迁移。

**自动安装（macOS ARM64）**：`agy` 从 Google 官方存储下载，校验发布清单的 SHA-512 和 Google 签名后写入 `~/.local/bin/agy`，不修改 shell 启动文件。桌面应用使用[固定发行版本](../clientInstaller.mjs)，从厂商域名下载并核对 SHA-256、应用标识、发布者、版本及 Gatekeeper，安装到 `/Applications`。桌面摘要参考 Homebrew Cask 元数据，不要求安装 Homebrew。安装失败时不跳过校验、不提权、不覆盖已有安装。可以关闭抽屉，在列表上方查看进度；服务中断后不重复执行未完成的写入和启动步骤。

**其他平台**：Linux x64 的 `agy` 自动安装要求官方 `linux_amd64.json`、受信地址、固定版本与 SHA-512 全部匹配，并校验 ELF 架构；清单变化时先走官方指引。Windows 和 Linux 桌面程序由用户从官方渠道安装。无法确认发布者、位置、版本或权限时不代为启动。详见[平台矩阵](client-hub.md#当前交付范围)。

**Windows Store 版 ChatGPT / Codex**：一键接入默认通过系统注册入口启动已确认未运行的应用。已运行时，「打开」只聚焦已核验窗口；配置变更需要重启时，先确认，再正常退出并重新启动，不强制结束。如果无法确认运行状态或窗口，仍可保存配置。后台会显示具体原因和「重新检测运行状态」；可从 Windows 开始菜单打开应用，或保存工作后在应用中正常退出，再重新启动。详见[桌面端共同验收标准](client-hub.md#macos-与-windows-桌面端共同验收标准)。

手动指定的 Codex 模型目录不自动同步，可在「检查并修复」中预览改用网关管理的目录。VS Code 的「查看详情」逐项列出与当前模型目录不兼容的配置，不会自动删除它们。

**升级调用归属**：老配置继续可用，不在升级时重写。要启用分客户端统计，请在「更多 → 检查并修复」核对原账户与模型，确认后为 Codex、Claude 写入各自专用密钥。`serve` 在私有状态目录生成 `vscode.key`；仅在 VS Code 原生密钥框使用其内容，不写入 JSON。不要在多个客户端复用。主密钥变更后需重新配置这些客户端。Antigravity 使用独立授权，无需填入上述密钥。移除列表项不会撤销密钥。

**修改已有配置**：先保存工作并独立备份。Codex 和 Claude 在后台先「预览变更」，默认仅写入，重启需另选；出现 `CONFIG_FILE_CHANGED_SINCE_PREVIEW` 时重新核对差异。CLI `configure-codex` / `configure-claude` 写入后仍会尝试重启。以下 `BASE` 表示 `http://127.0.0.1:18189/providers/{provider}/accounts/{account}`，使用该账户目录中的原始模型 ID。

| 客户端 | 接入方式 |
|---|---|
| ChatGPT / Codex | 选择供应商，系统保留兼容的默认模型或在预览中给出替代模型；自动配置 HTTP Responses |
| Claude Desktop | 选择供应商，系统自动准备独立第三方配置，模型在 Claude Desktop 内选择 |
| VS Code Copilot | 原生 Custom Endpoint，按协议填完整 URL，如 `BASE/v1/responses` 或 `BASE/claude/v1/messages`；只用原生 Secret Storage 保存本机密钥 |
| Google Antigravity App | 官方 App 2.15.0+。选择路由和 Gemini 后「保存并启动」；若 App 正在运行，请保存工作并确认「保存并重启 App」。Linux 先手动退出。退出失败时不会强制结束进程 |
| Google Antigravity CLI | macOS ARM64 或 Linux x86_64 的 `agy` 1.2.15+。快捷启动需要支持 `--no-server` 的版本和图形终端（Terminal 或 `x-terminal-emulator`）。每次打开独立会话，不关闭已有终端 |

Antigravity 使用 `openai` Enterprise Gateway，仅提供支持 Chat 的 Gemini。新配置默认使用「统一 Gateway」，按 `供应商/账户/原始模型ID` 区分同名模型，不展示默认别名。也可明确指定账户并使用原始 ID。若统一目录不完整，先刷新或手动指定健康账户，不自动回退。两种模式均需要 OpenSSL。不要把 `BASE` 或 `proxy.key` 填入 Google 个人密钥设置。网关模式与 Google 登录互斥，遇到托管冲突请联系管理员。后台不会代为退出 Google 登录。

Antigravity 的「详情」显示各自的配置路径和目标。「仅保存」在 Rockfox 状态目录分别写入 `antigravity-app.json` 和 `antigravity-cli.json`，只保存供应商、账户和可选的模型 ID。替换前创建带时间戳的独立备份；「备份恢复」也能预览和恢复旧版 `.bak`。恢复不会重启客户端或修改 Google 设置。已配置后打开「配置」，不改选择即可「启动 App」「重启 App」或「新建会话」。打开抽屉不会自动启动或重启。也可使用[手动启动命令](../README.md#google-antigravity-app-and-cli)，沿用服务的 `COPILOT_PROXY_HOME`。桌面版启动后可关闭启动终端，交互式 CLI 保留自己的终端。

**首次升级注意：** 旧版本启动的 App 可能仍和 LaunchAgent 同属一个进程组，旧的临时地址也无法复用。升级前请先保存工作、正常退出旧 App，更新服务后从 Rockfox 重新启动一次。此后 App 独立运行，关闭客户端不会停止 HTTPS 入口。保持网关状态目录和 HTTP 端口不变，服务重启后即可复用原来的 HTTPS 地址和授权。中断的请求不会自动重放，待服务恢复后重试即可。

首次使用时网关在 `antigravity-https-<HTTP端口>/` 创建私有身份文件和一年有效的本机证书。此目录含私钥和授权，必须随状态私下备份，不能上传或设置系统信任。若日志提示 `ANTIGRAVITY_PORT_BUSY`，释放原 HTTPS 端口后重启服务，不能静默改端口。证书到期或需要撤销旧授权时，运行 `node "$CLI" rotate-antigravity --port 18189 --confirm`。此操作会在原端口换证并撤销全部 Antigravity 密钥，需从 Rockfox 重新启动相应客户端，不影响其他客户端或网关主密钥。

验收时分别在 App 和 CLI 选择 Gemini，新建会话并核对实际回复、诊断中的供应商、账户、模型与终态。重启网关后用原客户端再次请求，确认进程和所选账户不变。命令生成或模型可见不代表推理成功。

若选统一入口，OpenAI 基础地址使用 `http://127.0.0.1:18189/v1`，模型改用 `供应商/账户/原始模型ID`。不要把完整 ID 与固定账户地址混用。

**管理 API 兼容变化**：`POST /admin/api/configure` 必须回传 `/admin/api/configure/preview` 的完整 `expectedHashes`（含目标与目录摘要 `selection`）。省略 `restart` 不重启；只有显式 `true` 才请求重启。恢复必须回传预览的 `currentHash` 和 `backupHash`，参数名分别为 `expectedCurrentHash`、`expectedBackupHash`。冲突返回 409，重新预览后再决定；升级后请重新加载控制台。CLI 参数不变。

## 登录启动

### 独立候选包的运行目录

`rockfox-camp-cli` 和桌面应用首次明确启动服务时，先验证已有实例；如需新建，则按用户及实际状态目录取得启动锁，复核端口，再将独立 Node、公共载荷及 Windows 生产依赖保存到版本目录。新副本只复制本机架构的 MSAL 原生库，不改已有副本或 npm 安装目录。Windows 根目录为 `%LOCALAPPDATA%\Rockfox\CampServer\<目录标识>`，macOS 为 `~/Library/Application Support/Rockfox/CampServer/<目录标识>`。这是可执行文件目录，不存储网关密钥、账户或客户端配置。首次运行需要额外磁盘空间；单独卸载 CLI 或 App 不删除它。

`current` 是指向 `versions` 中已选版本的目录联接或符号链接。固定入口使用 `current` 下的 `node.exe`（macOS 为 `node`）和 `packages/bootstrap/launcher.mjs`；加 `--check` 仅复核绑定、端口及内容摘要，不启动服务。`start` 未指定端口时使用已保存的端口；遇到不同端口、目录身份错误、内容损坏或不兼容状态，先核对服务和安装目录，不删除私人数据、不自动降级。前台 `serve` 仍由当前终端管理。此机制不会自行修改原有计划任务或 LaunchAgent。

已托管的服务由[版本切换命令](cli.md#切换已托管的服务版本)升级和回退。先验证新目录，按实例安全停机，然后在原状态目录的 `service-backups/<备份 ID>/` 下私下保存本地密钥、账户绑定、接入选择、用量及对应端口的 HTTPS 身份。该目录含敏感数据，切勿上传。

候选服务通过仅限本次启动的内部请求核验健康、工作台和完整模型目录。激活前，普通 HTTP 请求和已恢复的 Antigravity HTTPS 入口均返回 `503 SERVER_NOT_READY`，不启动刷新循环；预检通过后超过 60 秒未确认则自行关闭。校验只读取客户端列表和任务，不提前创建列表或恢复中断的任务；Codex 和 VS Code 只预演同步，不写客户端文件。激活失败恢复原目录入口并重新启动原服务，不重放用户请求。

预检期间不保存新发现的 GitHub 账户分类、不迁移默认账户，也不覆盖现有目录缓存。Windows 上从未绑定 Microsoft 365 不妨碍只用 GitHub 的用户升级；若当前进程或已有目录缓存中之前可见的账户未经确认消失，统一目录仍标为不完整，不能据此激活候选或覆盖受管配置。

异常断电后若发现 `switch-back` 残留，先核实没有运行中的实例，并检查 `current` 和 `switch-back` 指向的本机版本、端口和状态目录。不要覆盖未知目标；仅在原版本核验无误后恢复原目录链接。用户数据不会随版本切换自动倒回；仅在确认损坏且状态格式兼容时，从私有备份恢复必要文件并保留原权限。

### 迁移已有登录启动项

安装版先运行 `rockfox-camp service startup --json`。它检查原状态目录对应的启动项，不加载或替换任务，不输出任务 XML、个人路径或账户资料。`kind` 为 `none`（未登记）、`managed`（指向固定入口）、`legacy`（可识别的旧版）或 `unverified`（不能安全接管）。Windows 核对任务所有者、普通权限、交互式登录触发器和唯一启动动作；macOS 核对用户 plist、标签、参数及状态目录。遇到未知动作、非本用户或目录不符时不要删除或覆盖。

只在 `legacy` 时迁移。先保存工作并确认没有活跃请求或安装任务。前台用 `Ctrl+C` 正常退出；Windows 的旧监控任务按[专项手册](windows-m365-best-practices.md)核对，macOS 先按下文卸载已加载的旧 LaunchAgent。保留原任务定义、plist 和状态文件。仍有监听者或旧任务在运行时，迁移命令不会强制结束进程或发送密钥。

```sh
rockfox-camp service migrate --plan --json
rockfox-camp service migrate --apply PLAN_ID --no-input --json
```

核对端口、版本、登录启动开关和影响后，替换 `PLAN_ID`。交互模式可直接运行 `service migrate` 查看摘要并确认。它备份私有状态及原启动定义，复用原端口和身份，验证候选服务后才更新登录入口。Windows 保留原触发器与开关；macOS 保留原 PATH，使用固定启动器并仅在异常退出时拉起。迁移成功启动一次当前服务，不意味着下次登录一定自启。失败时恢复可确认的原登记并保持原服务停止；若检测到并发修改或无法确认恢复，按 `RUNTIME_RECOVERY_REQUIRED` 提示核对 `service-backups/<备份 ID>/login-startup`，不覆盖未知设置。它是私有的原任务 XML 或 plist，不要上传。

仅修改**下次登录**行为用 `rockfox-camp service startup --set on` 或 `--set off`。首次启用前先 `setup`；非交互操作需要 `--confirm`。不会在当前会话自动停止或重新启动服务。macOS 此处报告用户 LaunchAgent 文件的登记状态，不代表当前已加载，也不覆盖系统禁用策略。现有 `install-service` 和下文的手动方法适用于旧式部署，请勿重复登记。

### 桌面设置

从 Windows 托盘右键菜单、macOS 菜单栏或离线页打开「桌面设置」。Windows 沉浸式标题栏右上角的「…」也能打开托盘菜单。拖动顶栏空白处移动窗口，双击可最大化或还原。关闭窗口只隐藏到托盘；要退出 App，选择「退出桌面应用」，不会停止本机服务。

**更新桌面应用**（`v0.1.2` 之后的实现）：在系统菜单选「检查应用更新…」，或到「版本更新 → 检查更新」。可以关闭自动下载、稍后提醒或在新版本准备好后点「重启并更新」。这不会切换本机服务。`v0.1.2` 及之前的安装需从 [GitHub Releases](https://github.com/Yanhu007/rockfox-camp/releases) 手动升级到首个带更新器的版本。详见[更新与恢复](release-and-updates.md#用户如何更新)。

**切换本机服务版本**是另一项操作。确认桌面应用与运行中服务的版本，再到「本机服务」预览和确认切换。切换会短暂停止模型接入；忙时请稍后再试。需要回到上一兼容服务时选「预览回退」，不要运行旧安装包覆盖新版服务。

**启动本机服务**控制下次登录后能否直接调用模型，**显示系统菜单**仅启动带 `--menu-only` 的桌面应用，不弹出工作台，也不代为开启服务。两项都不会在安装时自动打开。调试版不登记临时应用路径。卸载桌面应用前可单独关闭菜单自启，保留 CLI 和服务。

应用自带 Node，不要求安装 npm。设置页可重新检测依赖、预览迁移、切换或回退已托管版本、按实例停止服务，并在停机时[修复服务副本](cli.md#诊断与修复)。Windows 加载 Broker 模块不代表登录成功；macOS 按现有策略不启用 Microsoft 365。系统操作只允许从应用内置设置页发起，浏览器工作台不能操作系统登录项。

操作预览默认聚焦「取消」。按 Esc 取消并返回原操作，或用 Tab 移到「确认执行」。一旦开始执行，不能用 Esc 撤回；请等待结果后再操作。

### 旧式部署

先用 `Ctrl+C` 停止前台实例，避免端口冲突。配置持久启动后重新完成验收，不能只看任务状态。

**macOS**：从永久安装的 CLI 生成配置。`install-service` 只备份并写入 plist，不自动加载。已有服务需先卸载旧实例再加载。

```sh
node "$CLI" install-service --port 18189
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.kosmos.copilot-llm-proxy.plist"
launchctl print "gui/$(id -u)/com.kosmos.copilot-llm-proxy"
```

停止并卸载当前服务用 `launchctl bootout "gui/$(id -u)/com.kosmos.copilot-llm-proxy"`。plist 仍在时下次登录可能重新启动。Node、CLI 路径、端口或状态目录改变后重新生成并加载。

**Windows**：`install-service` 不适用。在任务计划程序库根目录创建名为 `Rockfox M365 LLM Gateway` 的当前用户登录触发任务，使用普通权限、交互登录上下文和固定的 Node、CLI 绝对路径，参数为 `"<CLI>" serve --port 18189`。保证状态目录和 PATH 与前台一致，避免重复实例，不使用 SYSTEM。后台只核验该名称的标准任务，不将其他名称或任务运行状态当作登录启动已启用。详见 [Windows M365 专项实践](windows-m365-best-practices.md)。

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
