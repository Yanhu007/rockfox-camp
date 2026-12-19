# Rockfox Gateway 工程手册

面向开发者和评审者。**现状**描述仓库已有行为；**规范**是新增或修改功能时的验收要求，不代表旧实现已全部满足。已知差距列在文末。

[架构设计](#架构设计) · [开发规范](#开发规范) · [管理后台 UX](#管理后台-ux) · [测试规范](#测试规范) · [部署手册](deployment.md) · [CI 与发布](ci-and-release.md)

## 架构设计

网关服务于单机、当前用户。保持一个 Node.js 服务、内置静态控制台和本地私有状态；Windows 的 M365 认证由独立 Broker 子进程完成。优先在进程内按职责拆分模块，不为代码组织引入常驻外部服务。

```mermaid
flowchart LR
    Clients["本机客户端 / CLI"] --> Gateway["server.mjs<br/>准入、路由、JSON / SSE"]
    UI["admin/app.js + admin/modules/<br/>原生 ES 模块"] --> Admin["admin.mjs<br/>管理 API"]
    Admin -->|"目录查询、合成推理"| Gateway
    Gateway --> Providers["providers.mjs<br/>账户解析、刷新目标、上游调用"]
    Providers --> Catalog["catalogService.mjs<br/>快照、时效、并发合并、调度"]
    Providers --> GitHub["githubAccounts.mjs<br/>gh 账户与登录"]
    Gateway --> Rules["capabilities.mjs<br/>模型分类与协议能力"]
    Admin --> Rules
    UI --> Rules
    Providers --> Broker["Windows Broker / M365"]
    Gateway --> Audit["state.mjs<br/>终态审计"]
    Audit -->|"近期记录"| Admin
    Admin --> Usage["usage.mjs / usageHistory.mjs<br/>时间窗与按日汇总"]
    Admin --> Health["healthAnalysis.mjs<br/>账户状态与近期终态"]
    Admin -->|"配置、备份与恢复"| Config["clients.mjs<br/>客户端文件"]
    Catalog -->|"变更通知"| CLI["cli.mjs"]
    CLI --> Sync["clientSync.mjs<br/>协调队列与纯决策"]
    Sync -->|"回调执行"| Config
    Config -->|"同步时读取分页目录"| Gateway
```

### 请求与身份边界

| 入口 | 模型 ID | 账户选择 |
|---|---|---|
| `/v1` | `github-personal/alice/model-a` | 统一目录中的完整 ID 固定供应商和账户 |
| `/providers/github-personal/accounts/alice/v1` | `model-a` | 地址固定账户；不得再次拼接供应商前缀 |
| `/providers/github-personal/v1` | `model-a` | 未明确指定账户时使用该供应商的默认账户 |
| `/github`、`/m365` 和默认别名 | 按[兼容路由契约](../README.md#native-apis-and-explicit-routing) | 仅兼容已有配置，不作为新配置的默认目标 |

- **客户端配置规范：** 新建配置默认选择「统一 Gateway」，使用完整模型 ID 区分各供应商与账户；「指定账户」作为可选精确路由，使用原始模型 ID。编辑、恢复和快捷启动保留已选目标，不因目录异常自动切换路由。
- 账户身份是 `(providerId, account)`，模型实例还要加上原始模型 ID。目录、缓存、用量和诊断使用相同身份。显式目标不存在或与请求头冲突时拒绝请求，不切换到账户默认值或其他供应商。
- [供应商注册表](../providerRegistry.mjs)定义身份来源和上游地址。[GitHub 账户管理](../githubAccounts.mjs)负责发现、分类和默认值；[认证层](../auth.mjs)按目标取凭据。调用 `gh` 时清除注入的 `GH_TOKEN`、`GITHUB_TOKEN`；M365 只在 Windows 实验性支持，其他平台拒绝，不使用替代登录方式。
- [网关](../server.mjs)只监听 `127.0.0.1`。健康、模型和推理接口要求本机密钥；[控制台](../admin.mjs)使用独立的 HttpOnly 会话和同源校验。后台目录读取和合成推理经 `fetchGateway` / `fetchGatewayWithMeta` 走正式路由，标记 `X-Rockfox-Source: admin`。预检与推理分别归因，诊断按实际请求的 `x-request-id` 匹配，查不到不拿最近一条替代。
- 保留 Responses、Chat Completions、Messages 的原生语义和流式字节。不要静默删参数、换模型、跨协议转换或重放已开始输出的请求。例外必须限定路由、记录变化并验证其他路径不变，例如 [M365 Desktop 的显式缓存 TTL 适配](../claudeCompatibility.mjs)。

### 目录与写入边界

- **现状：** [目录服务](../catalogService.mjs)按账户维护 `lastAttemptAt`、`lastSuccessAt`、错误及陈旧状态。`providers.mjs` 组织刷新目标。CLI 配置和自动同步走 `fetchCompleteCatalog`；后台走 `fetchPaginatedCatalog`。两条路径分别实现分页，不能用一条的测试证明另一条正确。
- **写入规范：** 每页保持目标与筛选不变，验证 `snapshot_version` 存在且一致，沿 `last_id` → `after_id` 取至末页。任何一页出现错误、陈旧、部分结果、游标异常或身份缺失都要停止写入。账户异常消失不等于用户确认删除；`partial: false` 本身不能证明目标完整。
- **同步规范：** [纯决策与协调队列](../clientSync.mjs)区分跳过、无变化、写入和失败；[适配器](../clients.mjs)执行文件操作。同一文件中待更新组须全部可确认。独立文件分别决策，混合结果分别记录。恢复后即使目录内容不变也要重新评估；无变化不写、不提示重启。
- **能力规范：** [共享规则](../capabilities.mjs)同时供 Node 和 `/admin/shared/capabilities.mjs` 使用。区分上游声明、网关路由、后台可测、客户端可配。后台支持七类合成测试；CLI `smoke` 只测三类非流式文本。`ws:/responses` 不等于 HTTP Responses。
- **会话型客户端：** [Antigravity](../antigravity.mjs) 仅向指定进程提供临时回环 HTTPS 地址、证书和会话密钥，不加入静态目录同步。菜单与推理都必须限定在启动时允许且当前完整目录仍支持的 Gemini 集合内，按所选范围走统一或固定账户的正式 Chat 路由。后台预览是 `admin`，客户端推理是 `client`；不得向客户端注入网关主密钥或改变系统信任。
- **快捷启动：** [App 与 CLI](../antigravityClients.mjs) 分开保存目标，启动前复核目录快照、原选择、目标和 App 运行状态。已运行 App 只能在确认后请求正常退出，CLI 使用独立终端。区分已保存、启动失败、进程已启动和实际推理成功；隔离测试注入模拟启动器，不触碰真实客户端。

### 状态与可观测性

| 数据 | 责任模块 | 规则 |
|---|---|---|
| 本机密钥、账户映射、Broker 绑定 | [state.mjs](../state.mjs)、[broker-worker.mjs](../broker-worker.mjs) | 私有目录在仓库外。损坏的身份状态不得静默重置；上游访问令牌不落盘 |
| 目录和客户端配置 | [catalogService.mjs](../catalogService.mjs)、[clients.mjs](../clients.mjs)、[clientApps.mjs](../clientApps.mjs) | `model-catalog-cache.json` 是可重建的快照，客户端文件是用户资产。读取、同步、切换默认配置、重启是不同操作 |
| 请求终态 | [server.mjs](../server.mjs)、[upstreamErrors.mjs](../upstreamErrors.mjs) | 按请求 ID 记录来源、阶段、结果、耗时和受控错误码。HTTP 200 不等于完成；流式成功还需协议终止标识且无业务错误。审计写入失败时停止新请求准入 |
| 本机用量、周期额度、官方账单 | [usage.mjs](../usage.mjs)、[accountUsage.mjs](../accountUsage.mjs) | 分开标注来源、时间、范围和样本。未上报、无权限、无数据和真实的零不能混用 |

本机日志可能含可见账户名和模型 ID。不得记录或分享密钥、上游令牌、一次性验证码、会话 Cookie、剪贴板内容、Broker 原始绑定 ID、提示词、响应正文、图片、工具载荷或原始上游错误。复现时只使用合成数据。

**统计边界：** 当前审计日志按 5 MiB 轮转，只保留上一份。后台用量从合并后的最近 10,000 条记录中筛选；`historyWindow` 描述筛选前的读取范围，`truncated: false` 不能排除更早的日志已轮转。Responses、Chat、Messages 的用量覆盖率是上报用量的成功数除以成功总数，不是历史覆盖天数。后台测试不是原生客户端验收。

**长期趋势：** [usageHistory.mjs](../usageHistory.mjs)在读取长期趋势时从近期记录按 UTC 日聚合，并非持续采集。默认启用、保留 90 天，目标上限 512 KiB。`usage-daily.json` 还存去重标识，不能当作只含计数的公开报表。保留天数不等于完整覆盖，清空汇总不删除审计日志。

**健康分析：** [healthAnalysis.mjs](../healthAnalysis.mjs)使用近期内存记录（最多 750 条）和账户快照。身份和目录异常按当前状态提示；推理按账户观察近 60 分钟，至少 3 条、失败至少 2 条且占比不低于 30%，最近连续 2 次成功解除该告警。样本按账户判断，不能用全局总数证明每个账户健康。先区分本机准入与上游错误，再解释 HTTP 状态。

## 开发规范

使用 [package.json](../package.json) 声明的独立 Node.js 运行时和 ESM。首次从锁文件安装用 `npm ci`。服务端延续 `.mjs`、显式相对导入和命名导出；前端保持静态资源可直接运行。引入依赖或修改目录结构时说明必要性、安装影响和迁移方法。

| 变更 | 先确定什么 | 同步检查 |
|---|---|---|
| 新供应商或账户类型 | 身份、平台、默认值、授权失败语义 | 精确路由、统一目录、CLI、后台、状态迁移和同名账户隔离 |
| 新协议或模型能力 | 区分上游声明、网关实现、客户端可用性 | 路由、目录分类、测试请求与响应判定、筛选、详情、诊断、用量范围 |
| 新后台页面或静态模块 | 页面状态归属、API 返回字段、空态和失败态 | [入口](../admin/index.html)、`STATIC_ASSETS` 白名单、[构建检查](../build.mjs)和实际安装包 |
| 客户端写入 | 明确哪些文件和字段由网关管理 | 备份、幂等更新、保留未知字段和其他模型组、恢复方式、重启影响 |

1. **在边界校验输入。** 使用已有账户校验器、`ProxyError` 和稳定错误码。区分本地拒绝与上游拒绝，不把异常转为空目录、零账单或成功。
2. **限制资源并传播取消。** 沿调用链传递 `AbortSignal`，复用有界读取；共享任务不能因单个等待者断开而破坏其他请求。当前网关默认并发 8、超时 10 分钟、请求体/非流式 JSON/单个 SSE 事件上限 32 MiB，不代表上游也接受这些大小。
3. **隔离副作用。** 文件写入复用 `writePrivate` 等现有机制；状态迁移需兼容旧格式或提供明确恢复步骤。通过参数注入目录、平台、时钟或外部调用，避免业务逻辑依赖开发者环境。
4. **按职责演进。** 扩展现有目录、同步、能力和页面模块，避免在 `admin/app.js`、CLI 和服务端各写一套判定。新增前端模块同步检查导入关系、`STATIC_ASSETS`、构建清单及独立安装包。

## 管理后台 UX

后台要让用户分清「已登录」「目录可读」「最近推理成功」「客户端已配置」和「原生客户端已验证」。它们是不同证据，不能用一个绿色状态代替。

| 场景 | 设计与验收要求 |
|---|---|
| 首次使用 | 优先引导添加账户 → 获取目录 → 测试推理 → 接入客户端，减少无数据图表 |
| 日常总览 | 优先显示影响使用的异常、原因和下一步。展示指标时标明统计范围，区分客户端与控制台流量 |
| 多账户选择 | 明确区分本页筛选、供应商默认账户、客户端固定账户。模型 → 测试 → 配置应保留精确目标；同名模型显示来源 |
| 客户端列表 | 可写客户端固定为「详情 / 备份恢复 / 配置」，配置始终是唯一主按钮；保存前后不增减或调换按钮。启动、重启和新建会话放在配置抽屉内。仅支持手动配置的客户端（如 VS Code）显示「详情 / 配置指引」。已配置不代表已验证推理 |
| 修改配置 | 显示变更前后、备份和是否重启；分开确认写入与重启。VS Code 密钥由原生 Secret Storage 管理 |
| 异常与恢复 | 区分认证失效、策略限制、限流和服务异常；保留请求 ID，能定位相关诊断。刷新时保留输入、焦点和展开状态，较早发出的请求不得覆盖用户的新选择 |
| 可读性 | 统一“刷新目录”“测试推理”等动作名。正文建议 14px，辅助信息 12–13px，普通文字对比度至少 4.5:1。状态不只靠颜色；支持键盘、Esc 关闭和焦点归还 |

## 测试规范

在仓库根目录按变更选择最小相关测试集。例如修改目录与路由：

```sh
node --test test/providerAccounts.test.mjs test/server.test.mjs test/admin.test.mjs
```

全量回归使用 `npm test`；`npm run build` 检查语法与资源存在性，不能替代行为测试。新增行为至少覆盖成功和关键拒绝路径；修复缺陷先写能复现原问题的用例。

| 范围 | 现有测试入口（`test/`） | 应验证的行为 |
|---|---|---|
| 账户、目录 | `providerAccounts.test.mjs` | 同名跨主机不串号、默认别名与固定账户、缓存重启与主动刷新 |
| HTTP 与流 | `server.test.mjs`、`claudeCompatibility.test.mjs` | 原生请求与字节保真、UTF-8 分片、异常终态、取消、超时、并发、大小边界、脱敏 |
| 认证、状态、客户端 | `broker-worker.test.mjs`、`auth-state-clients.test.mjs`、`clientApps.test.mjs` | 平台拒绝、Broker 绑定、并发续期、备份恢复、同步范围和重启条件 |
| Antigravity | `antigravity.test.mjs`、`browser.mjs` | 账户绑定、Gemini 白名单、托管冲突、HTTPS、流式转发与启动命令；不替代真实 App 和 CLI 对话验收 |
| 管理 API | `admin.test.mjs` | 会话、同源、确认、精确账户、正式路由、来源标记、日志恢复 |
| 统计 | `usage.test.mjs`、`accountUsage.test.mjs` | 三类原生用量、缓存加权、缺失样本、额度及账单权限状态 |
| 架构契约 | `architecture.test.mjs` | 七类协议映射、无文件系统的同步决策、合并与恢复重试 |
| 产品行为 | `product.test.mjs` | 按日汇总、清空与重读、恢复范围与冲突、健康样本与恢复条件 |
| 跨浏览器 | `browser.mjs`（`npm run test:browser`） | 两个视口的七页、刷新按钮实测对比度、菜单指针与键盘、非默认目标和预览。依赖安装见 [CI 与发布](ci-and-release.md) |

**自动化隔离：** 用 `node:test`、`node:assert/strict`、临时 `home` / `directory`、显式 `platform` / `env`、`port: 0` 和模拟上游。替换 `gh`、Broker、重启和远程请求；`t.after` 关闭服务、清理本用例资源。不要读取开发者配置或触发真实计费。

**界面验收：** 用模拟账户在 1280×800、390×844 检查空态、多账户、部分失败、加载、重试及主操作可达性。测实际控件的文字与背景，不用顶栏图标代替账户页按钮，也不只看整页滚动宽度。菜单在 Chromium 与 WebKit 分别用指针和键盘操作，覆盖失焦、Esc、抽屉关闭及异步刷新；脚本 `.click()` 不能证明指针事件顺序正确。涉及实际客户端时按[部署验收](deployment.md#验收)独立验证。

**账户验收：** 添加账户、更新认证、兼容登录接口和 CLI 共用 GitHub 登录管理器。模拟 `gh`、剪贴板和浏览器，验证选择后只启动一次、EMU 保留 `provider.loginUrl`、先尝试复制再打开、失败有手动入口。关闭时核对对应流程终态。收到验证码或目标账户已在列表中，不等于该身份完成了授权。删除只在隔离环境验证精确主机、账户、二次确认与缓存清理。

### 已知差距与回归判据

以下是**验收要求**，不是全量通过声明。已有用例覆盖缓存回退、显式部分目录、协议映射、模型覆盖率和上游限流；还须检查下列边界。发现误写、误报成功或目标串用时，停止相关范围的交付。

| 输入场景 | 必须能观察到的结果 |
|---|---|
| 缓存仍有效，手动刷新遇到上游 503 | 可以显示旧目录，但保留上次成功时间，另报本次尝试时间和错误；不显示“刷新成功” |
| 统一目录 `partial: true` 或仍有 `has_more` | 不用子集全量覆盖本机目录。取齐分页并确认完整后再同步；否则保留原文件并提示原因 |
| Embedding 模型可测试，或上游仅声明 `ws:/responses` | 列表、详情、测试按钮和真实路由对能力的判断一致；不把 WebSocket 声明当成 HTTP 支持 |
| 同一模型两次成功、一次失败，只有一次成功上报用量 | 总请求 3，成功 2，用量覆盖 1/2；不能只用上报样本作分母。当前用量统计只计 Responses、Chat、Messages |
| 已认证账户一次推理返回上游 429 | 显示本次请求受限及相应诊断，不把整个账户判为断开或要求重新登录 |
| 首次刷新失败、账户状态异常或第二页缺版本 | 无成功历史时成功时间为空；不能将不确定的统一目录写入客户端。校验原文件字节、备份及重启通知 |
| 配置或恢复前后有其他编辑 | 仅预览受管字段，复核目标和备份版本，保留无关编辑。无法可靠识别时拒绝自动恢复 |
| 同日超过 2,000 条、空间裁剪、清空后重读 | v2 按有序审计时间和同毫秒标识增量处理；重读不重复累计，清空持久化排除边界。旧版计数不追溯修正 |
| 本机 `GATEWAY_BUSY`、不同账户各少量失败 | 本机拒绝不能报成上游限流；账户样本不足不能报正常。总览与用量页按相同来源和成功样本比较延迟 |

提交评审时说明行为变化、兼容性、已验证与未验证范围；触及状态或客户端文件时附恢复方法。不要用历史验收记录代替本次结果。
