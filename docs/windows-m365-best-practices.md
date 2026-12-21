# Windows M365 Gateway 安装与双客户端配置 Instructions

适用于在 Windows 本机部署本仓库，并将 M365 模型接入 VS Code Copilot 和
ChatGPT/Codex 桌面端的安装、维护与排障任务。本文依据 2026-11-19 本次会话的实际结果整理。
它不是自动执行脚本；执行者必须先核对当前版本、账户授权和实时模型目录。

## 1. 必须保持的边界

- 网关仅监听 `127.0.0.1`，包括健康检查在内的所有接口均须鉴权；不要开放到局域网。
- 明确选择 `m365` provider。不要因为历史示例使用 GitHub，就把 M365 请求改到
  `/github`；也不要在模型失败时自动切换提供商或偷偷改写模型 ID。
- 保留已有模型组、provider、MCP、插件、hooks 和用户偏好。修改前做私有备份，
  不要整文件覆盖，不要把备份、密钥或账户文件加入仓库。
- 本地网关密钥不等于 M365 access token。使用官方 MSAL Native Broker 登录，
  不提取浏览器令牌，不读取其他客户端的 token cache，不绕过组织策略。
- 本次用户禁止 Computer Use。优先使用 CLI 和原生配置接口；不要把“无需 UI”
  错误理解为“可以直接编辑凭据数据库”。一次性辅助扩展须另获用户同意。
- 遇到执行权限拒绝时，按原生提示在交互模式申请批准；未批准前不换工具绕过。
- **用户已确认新建 VS Code 会话正常，不要求降低到 128K。保留现有上下文配置，
  不得把排障建议擅自变成配置变更。**

## 2. 安装前识别真实环境

### GitHub 身份与命令环境

如果任务指定 GitHub 账号，先确认 `gh` 当前账号和目标仓库访问权限。
Windows PowerShell 中所有 `gh` / `git` 调用都使用清除注入 token 的形式：

```powershell
& 'C:\Program Files\Git\usr\bin\env.exe' -u GH_TOKEN -u GITHUB_TOKEN gh api user --jq .login
& 'C:\Program Files\Git\usr\bin\env.exe' -u GH_TOKEN -u GITHUB_TOKEN git --no-pager status --short
```

不要输出 token。清除环境变量本身不保证 SSO 已授权；若认证失败，应报告，
不能退回注入 token，也不能改用 GitHub MCP 绕过。

### 客户端身份与路径

先核对运行进程的可执行文件路径、实际配置目录、当前 profile 和版本，
不要仅依赖 PATH、窗口标题或进程名。

| 组件 | 本次确认结果 | 必须避免的误判 |
|---|---|---|
| VS Code | `%LOCALAPPDATA%\Programs\Microsoft VS Code\Code.exe`，1.147.0，Copilot 0.75.0 | PATH 中的 `code.cmd` 指向另一个系统级安装 |
| VS Code CLI | 同一用户安装下的 `bin\code.cmd` | 用错 CLI 安装扩展或读取错误版本 |
| ChatGPT 窗口 | Windows Store 包 `OpenAI.Codex`，进程名为 `ChatGPT.exe` | 当成普通 ChatGPT 云端模型选择器 |
| Codex 引擎 | 该应用安装目录内 `resources\codex.exe`，0.169.0-alpha.11.1 | 使用 PATH 中另一个 Codex 版本验证桌面端 |
| Node | 本次为 26.13.0；仓库最低要求以 `package.json` 为准 | 使用 Electron ABI 的原生依赖替代 Node 依赖 |

应用资源目录可能含版本子目录，不要硬编码本次 VS Code 的 commit 路径。
以上版本仅是本次验证基线，不是后续安装必须锁定的版本。

## 3. 网关安装、认证与持久启动

1. 在当前隔离 worktree 阅读文档并构建，不修改主 checkout。
   首次安装依赖使用 `npm ci`，构建使用 `npm run build`，通过 `npm pack` 生成分发包。
   已有依赖且没有缺包时，不为排障反复重装。
2. 将分发包独立安装到 `%APPDATA%\copilot-llm-proxy\app`。
   最终入口为 `app\node_modules\rockfox-camp\cli.mjs`，
   不能让持久任务依赖临时 worktree 或会话目录。
3. 使用已安装的 CLI 执行 `init`、`login-m365`。
   本次 Windows Native Broker 登录成功；需要用户认证或设备合规处理时，
   等待正常授权，不能以替代 public client 或其他登录方式规避策略。
4. 前台确认可以启动，再配置持久任务。当前 `install-service` 只生成 macOS
   LaunchAgent，不是 Windows 服务安装命令。
5. Windows 使用当前用户的登录触发计划任务，使用同一用户的交互登录上下文和普通权限，
   不存储账户密码。不要改成 SYSTEM 运行后期待能访问用户的 Broker 身份。

本次持久部署约定：

| 项目 | 值 |
|---|---|
| 状态、安装与私有备份目录 | `%APPDATA%\copilot-llm-proxy` |
| 登录入口 | `%APPDATA%\copilot-llm-proxy\start-gateway-hidden.vbs` |
| 监控脚本 | `%APPDATA%\copilot-llm-proxy\start-gateway.ps1` |
| 计划任务 | `Rockfox M365 LLM Gateway` |
| 本地地址 | `http://127.0.0.1:18189` |
| 审计日志 | `gateway.log` |
| 进程日志 | `service.stdout.log`、`service.stderr.log` |

将安装包根目录的 `start-gateway.ps1` 与 `start-gateway-hidden.vbs` 复制到上表的状态目录。
计划任务执行 `%SystemRoot%\System32\wscript.exe`，参数为
`//B //NoLogo "<状态目录绝对路径>\start-gateway-hidden.vbs"`。直接执行 `powershell.exe`
时，Windows Terminal 可能在 PowerShell 解析 `-WindowStyle Hidden` 前已创建窗口。
由无控制台的 WScript 在创建进程时指定隐藏，并等待监控完成，将退出码返回计划任务。
脚本设置 `COPILOT_PROXY_HOME`，清除 `GH_TOKEN` / `GITHUB_TOKEN`，
默认使用 `%ProgramFiles%\nodejs\node.exe`（其他安装位置在 VBS 文件名后追加带引号的 Node 绝对路径）。
Node 使用独立的无控制台进程。正常退出不重试；异常退出写入 `service.stderr.log`，
依次等待 5、10、15 秒重试，连续失败后向计划任务返回失败。稳定运行 10 分钟后重置计数。
正常运行时任务为 Running；若任务宿主被中断，仍需核对监控和监听进程。
监控进程独占 `service.lock` 的写权限并记录自己的 PID；文件存在不代表进程存活。
维护时先停止任务，再用启动命令行（当前脚本路径和 `-Supervise`）、进程创建时间、
监听端口与父子关系核实身份，先停止监控进程再停止对应的 Node，避免触发自动重启。
进程日志应有大小控制；本次为启动时超过 5 MiB 轮转。
计划任务配置失败重试、避免重复实例，并取消默认运行时长限制。

```powershell
Get-ScheduledTask -TaskName 'Rockfox M365 LLM Gateway'
Start-ScheduledTask -TaskName 'Rockfox M365 LLM Gateway'
```

“任务为 Running”不等于部署成功。还需确认鉴权健康请求成功、实际推理成功，
且真正监听地址只有回环。预期无密钥为 401、带浏览器 Origin 或异常 Host 为 403。
验证 Host 时使用能确实发送指定 Host 的客户端；本次 Node `fetch` 未可靠发送该覆盖值，
最终使用 `node:http.request` 完成验证。

## 4. 实时目录与 VS Code Copilot

### 按账户目录配置，不按旧示例猜测

服务启动后执行 `models --provider m365`，依据每个模型的
`supported_endpoints`、能力和精确 ID 生成配置。模型数量不能作为永久常量。

2026-11-19 的历史目录有 5 个 Claude、4 个 GPT，不代表当前账户仍提供这些模型。
验证 Claude 时，只核对目标 M365 账户的完整实时目录。若没有声明 `/v1/messages`
的 Claude 模型，记录为「本次目录无可测模型，未执行 Messages 推理」，不要用历史
配置补齐，也不要据此判定网关不支持 Messages 或账户已永久失去权限。

| 模型 | VS Code API 类型 | 完整 URL |
|---|---|---|
| Claude | `messages` | `http://127.0.0.1:18189/m365/claude/v1/messages` |
| GPT | `responses` | `http://127.0.0.1:18189/m365/v1/responses` |

不要只配置 Claude，也不要把 Claude Desktop 的较短 gateway base 直接复制为
VS Code 完整 URL。本次单个 `customendpoint` 组 `M365 Local` 可逐模型指定 `apiType`。
保留原来的 3 个模型组，启用 `"chat.agentHost.byokModels.enabled": true`。

本次设置为 `toolCalling: true`、`vision: false`、`maxOutputTokens: 8192`；
GPT 设置 `statefulResponses: false`，推理力度取自实时目录。
不要仅凭上游模型名称就宣称图片、WebSocket 或其他能力可用。

### 密钥必须通过该版本支持的 Secret Storage 路径保存

**已确认的坑：直接给模型组 `apiKey` 写入明文字符串，在本次 VS Code 版本中无效。**
即使 JSON 合法、文件 ACL 私有，`secret: true` 配置解析仍会忽略直接字符串，
请求最终出现本地 `401 INVALID_LOCAL_KEY`。重启、升级或反复重写明文不是修复。

正确的最终形态为 VS Code 原生生成的引用，例如：

```json
{
  "name": "M365 Local",
  "vendor": "customendpoint",
  "apiKey": "${input:chat.lm.secret.<generated-id>}"
}
```

示例不含 `models`，不是可直接覆盖整个配置的文件。引用 ID 必须由 VS Code 生成，
不能编造或从其他机器复制。配置位于默认 profile 的
`%APPDATA%\Code\User\chatLanguageModels.json`；其他 profile 要另行识别。

本次经用户批准的无 UI 修复方式：

1. 安装一次性本地辅助扩展，在 VS Code 扩展宿主中调用
   `lm.addLanguageModelsProviderGroup`，让 VS Code 核心写入 Secret Storage。
2. 因同 vendor/name 不允许重复，使用临时组名创建，再将返回的原生 secret 引用
   合并到原 `M365 Local` 组，保留其全部模型，仅移除临时组配置。
3. 确认模型实际回复后卸载辅助扩展，删除其源码目录与 VSIX。
   本次密钥归 VS Code 核心管理，不依赖辅助扩展继续安装。

该命令及其输入是本次版本的实现细节，不应视为跨版本稳定的公共 API。
升级后先确认当前实现或使用原生配置入口；不要直接编辑凭据数据库或修改客户端二进制。

## 5. ChatGPT/Codex 的 GPT 配置

**区分桌面应用和命令行引擎。** 本机已核实当前用户的 `OpenAI.Codex` 包、Store 签名、清单入口 `app/ChatGPT.exe` 和已注册的开始菜单应用标识。注册入口只能证明存在启动目标，不能证明应用正在运行或可安全重启。不要按进程名或 `resources\codex.exe` 单独认定桌面主进程。

Rockfox 通过 Windows 应用激活管理器启动已注册应用，不直接执行 Store 安装目录中的 EXE。聚焦与正常退出前重新核对当前会话、应用身份、进程标识与启动时间，并检查可操作窗口。Store 版的「关闭窗口」不等于退出进程，网关使用应用「文件 → 退出 ChatGPT」的可访问性命令，不模拟全局按键；找不到唯一可用的退出命令或等待超时时，不强制结束、不启动第二个实例。能力受限时的操作见[部署手册](deployment.md#我的客户端与安装)。真机验收应分别记录冷启动、已有窗口聚焦、取消重启、确认后正常退出和重新启动、退出超时及手动恢复；不能以启动请求成功或进程出现代替应用就绪或原生对话成功。

确认应用实际是 `OpenAI.Codex` 后，使用其本机配置：

- `%USERPROFILE%\.codex\config.toml`
- `%USERPROFILE%\.codex\m365-models.json`

新增、选择 M365 provider，同时保留原有 provider/MCP/plugins/preferences。
以下是配置片段，不是覆盖模板；密钥占位符必须在本机私下配置，不能原样使用：

```toml
model = "gpt-61-sol"
model_provider = "copilot_local_m365"
model_catalog_json = "C:\\Users\\<user>\\.codex\\m365-models.json"

[model_providers.copilot_local_m365]
name = "M365 Local"
base_url = "http://127.0.0.1:18189/m365/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
http_headers = { Authorization = "Bearer <local-gateway-key>" }
```

不要新增重复的 TOML 表；保留原 reasoning 等偏好。
本次该鉴权头包含的是本机网关密钥，不是 M365 token，但仍必须保护该文件。

### 精确模型 ID 不可互换

本次 M365 的 GPT ID：

```text
gpt-5.6-sol
gpt-5.6-luna
gpt-6-luna
gpt-61-sol
```

**M365 的 `gpt-61-sol` 不等于另一个 provider 的 `gpt-6.1-sol`。**
先前桌面端沿用旧模型选择，实际发送后者，导致 403 `model_not_allowed`。
修复不仅要检查 TOML 默认值，还要检查客户端实际请求使用的模型 ID。
不要以模糊匹配、自动别名或切换 GitHub provider 掩盖此问题。

### 独立模型目录与真正退出

自定义目录应以**该桌面应用自带引擎**的 bundled catalog 为模板，
保留所需内置提示及结构，再按实时 M365 目录修订 ID、名称、上下文和推理选项。
本次仅列出 4 个 GPT，显示名加 `(M365)`，不宣称额外 speed/service tiers、
Responses Lite 或图片能力可用。

验证时使用实际引擎的 `debug models` 和
`app-server --print-startup-config --strict-config`；
输出必须先脱敏，不能直接把包含鉴权头的完整配置打印到终端或聊天。
`debug models --bundled` 会跳过自定义目录，不能用它验证自定义模型是否生效。

**关闭窗口不等于退出应用。** 本次窗口重开后旧后台 `codex.exe` 仍在运行，
所以新目录不可见、旧模型 ID 继续被使用。应在用户同意后通过应用/托盘 Quit
完全退出再启动，以进程启动时间确认后台确实更新，而不是反复编辑正确的配置。
本次完整退出后，用户看到 4 个 M365 GPT 并确认正常回复。

不要主动结束其他应用会话；需要中断时先获得用户同意。
若需要终止进程，只能针对已确认的具体 PID，不能按进程名批量终止。

## 6. Windows 权限与备份

- `proxy.key`、状态目录、含密钥的客户端配置及所有备份都需要 Windows ACL 保护。
  POSIX `0600` 在 Windows 上不能替代 ACL，也不能用权限位断言通过与否单独判定泄露。
- Windows 上执行全量回归，但不执行 POSIX 权限位断言；实际 ACL 必须另行检查。
- 优先检查现有 ACL，再对明确的目标文件做最小修改。不要为修一个文件递归重置
  整个用户目录、`.codex` 或安装目录权限。
- 本次新建 `DirectorySecurity` 后 `Set-Acl` 遇到 `SeSecurityPrivilege` 问题；
  采用针对性的 `icacls` 调整成功。不要盲目提升权限或重复失败路径。
- 修改含 Codex 沙箱规则的配置时，保留原有 DENY 保护。禁用继承之前区分
  “复制已有继承规则”和“删除继承规则”，不要连带移除沙箱的拒绝写入规则。
- 应用可能通过原子写入重新创建配置并继承父目录 ACL；本次确实发生过。
  应在客户端重新保存后复查，不能宣称一次设置即可永久保持，也不要增加无关后台监控。
- **非敏感模型目录与秘密目录分离。** 本次 Codex 模型目录最初放在网关私有目录，
  运行时沙箱给该目录增加了读取权限；后来移到 `.codex\m365-models.json`，
  再恢复网关私有目录 ACL。不要让应用为读取公开模型元数据而扩权整个密钥目录。
- 审计只记录必要的时间、请求 ID、provider、状态、阶段和允许公开的错误码；
  不记录提示词、工具结果、Authorization、Broker token 或完整客户端配置。

## 7. 按证据排障与验收

| 症状 | 本次确认的原因或证据 | 正确处理 |
|---|---|---|
| VS Code `401 INVALID_LOCAL_KEY` | 明文 `apiKey` 被客户端配置解析忽略 | 使用原生 Secret Storage，核对引用；不要先要求重启 |
| Codex 403 `model_not_allowed` | 实际发送旧 provider 的 `gpt-6.1-sol` | 使用目录中的 `gpt-61-sol`，核对实际请求 |
| TOML 正确但 M365 模型不可见 | 旧后台未退出，仍使用旧目录 | 经用户同意完整 Quit，再检查后台启动时间 |
| 外层 502，内层 413 `UPSTREAM_REJECTED` | 网关审计的 `phase=upstream`、`status=413`；不是本地鉴权失败 | 先用相同模型的新会话/短请求区分长度问题，不重置密钥 |
| `messages/count_tokens` 返回 404 | 本次上游不支持该调用，虽网关有转发路由 | 不把路由存在当成上游能力，也不虚构计数结果 |
| 推理成功但 hooks 报错 | 既有 hooks 的独立故障 | 分开报告，不为模型安装擅自修改 hooks |

### 413 的最终结论与用户决定

本次 Opus 5.5 的小请求和 128,136 字节合成请求均成功。
无推理内容的合成请求探测中，2,000,000 字节到达上游业务校验并返回 400，
2,097,151 字节返回 413，说明请求体限制在约 2 MB 附近。
**这不是精确测得的固定上限，不要写成严格的 2 MiB，也不能推广为所有模型和接口的合同。**

原失败请求未记录字节数，因此未确认具体是历史、附件还是工具定义占满了请求。
用户随后确认**新建会话正常**；结合错误阶段和合成探测，旧会话请求大小是主要原因。
不要把外层 502 当作网关宕机，更不要因 HTTP 200 的短请求就保证长会话也可用。

目录中的 token 上下文窗口不等于 HTTP 请求体大小上限。
当前仍保留 Claude `1,000,000` 和 GPT `1,050,000` 的目录上下文值；
**用户明确拒绝调整到 128K，未做该变更。** 再遇到此类问题优先新建会话、
在客户端支持时压缩历史，或减少不必要附件；不要静默丢弃消息、工具或上下文。

### 交付前检查

- 独立安装和持久入口不依赖 worktree；任务实际运行且端口只有回环。
- 正确密钥健康请求成功；无密钥、异常 Origin/Host 的拒绝行为符合预期。
- 从当前账户实时目录取得模型 ID，不只是静态写入客户端模型列表。
- 对声明可用的模型验证文本、流式完成和工具调用；工具调用探测不执行真实工具副作用。
- 用实际客户端确认生效：模型可见、选择正确、实际能回复。
  CLI 成功不能代替桌面端成功，模型注册成功也不能代替真实推理。
- 不扩大验收结论：本次逐模型文本和工具调用成功，两个客户端也确认回复；
  不代表每个模型在两个客户端的所有工具组合、图片、长上下文等场景均已验证。
- 原配置与私有备份保留，辅助扩展/临时 VSIX 已清理；没有遗留明文 VS Code 密钥。
- 清楚报告已验证范围、失败项和剩余用户操作；空闲、启动进程或写完文件都不等于完成。
