# Rockfox 多产品遥测方案

> **一期已在隔离环境接通，未部署到生产，未开启真实上报。** [实施计划与验收记录](product-checklist.md#产品遥测)是唯一进度来源。下文的生产域名是预定地址，成本是估算。二期仍暂停。

**Rockfox 是组织，Camp 是首个接入产品。** 一期只回答：每个产品有多少安装实例首次启用、仍在主动使用、分别运行在哪些系统和版本上。不同产品共用 Cloudflare 接收和统计服务，不共用用户标识。

| 范围 | 产品行为 | 数据边界 |
|---|---|---|
| 一期 · 基础统计 | 获准放行的正式包自动统计，没有用户开关，不弹授权框。只读展示状态和示例 | 仅限下文列出的产品、发行版本、平台和活跃计数标志 |
| 二期 · 业务统计 | 暂缓，确有必要再立项；默认关闭，按产品单独取得明确同意。开关只影响二期 | Provider、Client、两者搭配、AI 请求和 Token 等。一期不为此埋点、采集、缓存或预留扩展字段 |

Camp 现有的[本机用量、诊断和审计](engineering-handbook.md#状态与可观测性)保持本地运行。遥测不读取这些文件，不经过推理链路，也不把模型流量转发给 Cloudflare。

## 产品如何区分

| 层级 | Camp 示例 | 规则 |
|---|---|---|
| 组织 | `rockfox` | 本方案只服务 Rockfox 一个组织，上报方不传组织标识。同一组织可使用多个域名；域名只是访问地址，不参与产品归属或统计去重 |
| 产品 | `product_id: "camp"` | 组织内永久唯一的统计键。展示名为 Rockfox Camp；改名、改图标或换包名不换键，退役后不复用 |
| 发行形态 | 桌面 App | [App 标识](../apps/desktop/src/updates/manifest.rs) `com.rockfox.camp` 对应 `camp`。`rockfox-camp-cli` 是 App 的内部归档，不是独立产品或发行渠道 |
| 使用入口 | `desktop`、`cli`、`portal` | 分别为桌面、交互使用内置 CLI、直接使用浏览器工作台。内嵌工作台归桌面，App 内部调用 CLI 不另计，Server 不算入口 |

[Worker 注册表](../apps/telemetry/worker.mjs)按 `product_id` 登记展示名、协议版本、[支持的组合](../packages/contracts/telemetry.mjs)及每日上限。接收端的 `RELEASES` 再限定该产品已放行的版本、入口与目标架构；报表端按读者授权筛选。首批只注册 `camp`。产品键由发行包固定，不从应用名称、URL 参数或用户配置推断。缺失、未知或停用的产品不能写入，更不能默认归到 Camp。

新增产品时分配新键，定义哪些行为代表该产品的主动使用，单独配置预算、读权限和发行范围，再用隔离数据验证。**同一个人在同一天使用两个产品，各产品各计一次。** 组织视图可以按产品并排比较或展示「产品活跃实例合计」，不能声称是去重后的 Rockfox 用户数。

## 一期指标与口径

**统计单位是产品安装实例，不是自然人。** Camp 以同一系统用户的同一[实际状态目录](camp-naming.md)为一个实例。桌面、内置 CLI 和 Portal 共用计数；保留状态重装、升级或重启不重新激活。清空状态、换机或换独立状态目录可能重新计数。不用硬件指纹补齐。

| 报表 | 计算方式 | 不能据此推断 |
|---|---|---|
| 新增与累计激活 | 新建状态后首次主动使用计一次新增；按产品从上线日起累计。首次观察到的存量升级和来源不明实例分别列示 | 下载量、未运行的安装、当前未卸载数量 |
| 日活（DAU） | 每个实例每个 UTC 自然日最多贡献一次 | 启动次数、AI 推理活跃人数 |
| 周活、月活（WAU、MAU） | 本机分别标记周一开始的自然周、自然月内第一次活跃；云端只累加相应标记 | 不能相加每日活跃数，也不是滚动 7 天或 30 天 |
| 系统与架构 | 按首次激活或本周期首次活跃时的系统、运行包架构分组，分别展示 macOS、Windows 及占比 | 架构不是物理设备型号；不从下载文件名推算活跃 |
| 入口与版本 | 按当天首个主动入口及其发行版本分组；直接使用浏览器时取提供工作台的 Server 版本 | 首入口占比不是各入口的全部使用量 |
| 观察到的升级率 | 当日首入口版本高于该入口历史最高版本的实例数，除以可比较实例数（更高或相同）。首次观察或版本较低时仍计入活跃和版本分布，不进分母。同日后续操作只更新本机基线，不改日报 | 更新器成功率、另一个入口的版本变化 |
| 次日、第 7 日、第 30 日留存 | 新增激活报告已确认入账后，由本机判断回访是否恰好在对应日。按产品用回访命中数除以对应激活日的新增数，不传跨日标识 | UTC 当天还没有回访时显示「—」，不提前报零。分母为零或已知数据不完整时也不显示为 0% |

**主动使用**包括从原生菜单打开工作台、从桌面设置切换到指定工作台页面、在恢复页选择「暂不升级，打开工作台」，以及前台可信点击或按键。恢复页自动连接不计活跃。CLI 只在用户回答已有交互提示并成功完成管理操作后计入。脚本也能继承终端，因此没有问答的命令不作为人工使用证据，不为统计增加提示。安装器自动拉起、更新重开、登录自启、仅显示菜单、后台轮询、健康检查、脚本及内部 CLI 调用均不计。无法确认是用户主动打开时，等首次明确交互。只通过外部 AI 客户端使用网关的实例不计入一期活跃。

例如，周一首次使用 Camp 桌面版，随后在同一状态目录使用 CLI：当天新增、日活、周活各计 1，首入口为桌面。周二先使用 CLI：日活计 1、周活不增加、周一批次的次日留存计 1。无论两天内发生多少推理，报告都不变。

## 数据从本机到云端

```mermaid
flowchart LR
    A["Camp · App / CLI / Portal"] --> B["Camp Server<br/>本地按日去重"]
    B --> W["Rockfox Telemetry Worker<br/>校验产品与字段"]
    P["后续产品 · 独立本地状态"] -.-> W
    W --> D[("D1 · 分产品计数<br/>短期去重回执")]
    D --> R["只读运营报表<br/>按产品授权"]
```

### 本机计数与投递

- [桌面壳](../apps/desktop/src/lib.rs)、[CLI](../apps/cli/index.mjs) 和工作台只向本机传递主动使用信号及入口版本，不传命令名、参数或页面内容。[Camp Server](../packages/server/runtime.mjs) 是唯一计数和发送方，复用[本机操作契约](../packages/contracts/operations.mjs)。不为统计启动已停止的服务，不增加常驻进程。
- 工作台与后台同版。检测到后台重启或切换时，[工作台整页重载](deployment.md#工作台与后台重启)，取消旧页面请求，不重放旧活动。重载本身不计活跃，下一次主动操作由当前服务按状态目录和日期去重。后台启动标记、目录和启动时间不进入报告。单次活动请求失败不把工作台标为离线。
- [本机计数器](../packages/server/telemetry.mjs)用[私有写入](../state.mjs)串行、原子地保存 `telemetry.json`，只含格式版本、周期标记、判断留存所需的激活信息、各入口已观察到的最高版本和待发队列。持有服务锁、尚未初始化网关时，空目录记为全新，已有网关身份文件记为存量，其余记为来源不明。已有统计状态不可读时暂停统计，提示本机错误，不重置为首次激活。
- 每个活跃日首次命中即生成一份报告。首日可立即异步投递，后续错峰、按日顺序发送；无活跃不生成心跳。首次投递前若仍未确认新增激活，不标记留存。重试使用同一报告编号和内容，按原活动日入账。不因换入口、重启或版本切换再发一份。
- 只接受 UTC 当日及前 6 天，队列最多 7 份。单次超时 5 秒，禁止重定向；断网、超时、限流或服务端故障时指数退避并错峰，每份最多尝试 36 次，过期丢弃；格式错误不重试。发送前先保存已用次数和下次允许重试的时间，最后一次不再保留重试项。服务退出中止网络请求，重启不能绕过退避或次数限制。发送失败不触发现有审计失败停服逻辑。最近 7 天标注可补报，离线过期会造成少计。
- **激活确认与队列清理分开。** 例如 12 月 1 日的激活补报在 7 日午夜前入账，8 日收到回复时旧报告已过期。只要成功回执仍对应本次激活，就保留确认，不重发过期报告，也不移除 8 日的回访报告。该实例的第 7、30 日回访仍可计入；被拒绝的激活不计留存。

### 一期上报契约

预定生产入口 `POST https://telemetry.rockfoxai.com/v1/daily`，只收 `application/json`，上限 1 KiB。一份报告表示一次产品日活。下例是一个新激活实例的完整字段集，不是实际用户数据。

```json
{
  "product_id": "camp",
  "report_id": "cc6f2161-19c0-45be-9f18-bc40b3c09627",
  "day": "2026-12-29",
  "platform": "macos",
  "arch": "arm64",
  "entry": "desktop",
  "version": "1.2.3",
  "activation": "new",
  "first_in_week": true,
  "first_in_month": true,
  "retention_day": null,
  "version_change": null
}
```

`report_id` 为每份报告独立生成的随机 UUID，只用于重试去重，不是 `installation_id`。`activation` 取 `new`、`existing`、`unknown` 或 `none`（非首次观察）；`retention_day` 只取 `1`、`7`、`30` 或 `null`；`version_change` 只取 `up`、`same` 或 `null`（不参与比较）。版本按数值段比较。新激活不能同时命中留存或升级。

Camp 三个入口都只接受桌面 App 的四个发行目标：`platform` 为 `macos` 或 `windows`，`arch` 为 `arm64` 或 `x64`。Worker 按产品注册表校验实际发行组合、版本、日期和字段类型，拒绝额外字段、任意属性包和自由文本。`product_id` 是分类键而非身份凭证；公开写入口按产品限流，不在发行包内放共享云端密钥。自报统计不用于计费或授权。

新写入和已提交的重复报告均返回 `204`。无效字段或版本返回 `400`，产品暂停返回 `403`，超出大小或非 JSON 返回 `413` / `415`，限流或产品额度耗尽返回 `429`，无法确认事务提交返回 `503`。响应不回显报告。

### 云端存储与查询

| D1 表 | 唯一键 | 内容及保留 |
|---|---|---|
| `report_receipts` | `(product_id, day, report_id)` | 只保留去重键；活动日退出接收窗口后清理，过期报告不再接收 |
| `product_daily` | `(product_id, day)` | 产品级新增、存量首次观察、活跃、周月首次活跃、各留存日命中及升级计数 |
| `platform_daily` | `(product_id, day, platform, arch)` | 各系统与架构的激活和活跃计数 |
| `entry_daily` | `(product_id, day, entry, version)` | 各入口和版本的活跃、可比较及升级计数 |

用一次 [D1 事务批处理](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch)先插入唯一回执，再递增三张汇总表。任一步失败全部回滚。仅确认同一回执已存在时按重复成功处理，不能忽略插入冲突后继续累加。补发、并发和响应丢失不得多计；不同产品即使报告编号相同也互不影响。

长期只保留汇总计数，不保存报告原文或逐实例明细。三张汇总表是同一批数据的不同视图，不能相加；不支持任意维度交叉追踪。回执从在线表删除后，[D1 恢复点](https://developers.cloudflare.com/d1/platform/limits/)仍可能保留旧数据（免费版 7 天、付费版 30 天）。

[内部只读报表](../apps/telemetry/reports.mjs)预定地址为 `analytics.rockfoxai.com`，与公开写入口及 Camp 本机控制台分开。登录后 `/` 仅列授权产品，`/camp?day=2026-12-29` 看指定 UTC 日及此前 30 天，`/camp.json` 导出同口径汇总。省略日期默认今天。留存以选定日为回访日，分别对照 1、7、30 天前的新增批次。比例按一位小数显示，若正值会被舍入为零，则保留两位有效数字。页面和导出均禁用缓存，未授权产品返回 `404`。

## 隐私和用户控制

**一期没有用户开关。** [系统信息 → 隐私与数据](../admin/modules/telemetry.js)和 [CLI](cli.md#基础使用统计) 只展示本机服务的统计状态和合成示例，不提供设置接口。发行放行与接收端暂停属于运维控制，不是用户偏好。

> **Camp 基础使用统计**
>
> 本机服务每天最多生成一份报告，统计启用、活跃、系统和版本。不发送账户、对话、模型调用或设备标识。

本机用量历史设置只管理本地趋势，不影响一期日报。已汇总的计数无法按个人查询或删除。

不生成长期云端安装标识，不使用设备指纹、路径、账户或本机密钥的散列。不保存 IP、地理位置、精确活动时间、请求头或原始错误，不关联 CDN、更新或其他产品的记录。Cloudflare 处理网络连接时可见[来源 IP](https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-connecting-ip)；须显式关闭默认的 [Workers 请求日志](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)，核对日志导出和备份保留边界。上线前按发行地区核对告知、退出及免事前同意的适用条件，不能仅凭没有姓名就认定豁免（[监管指引示例](https://www.cnil.fr/en/sheet-ndeg16-use-analytics-your-websites-and-applications)）。

**只有二期业务统计提供用户开关，且不覆盖一期。** 若未来决定统计 Provider 配置、Client 安装与使用、二者搭配、请求或 Token，须另定用途、最小字段、独立接口与存储、保留和删除规则。用户明确同意该产品的业务统计后才开始采集，撤回时仅停止二期，不追溯本地历史，不改变一期计数、队列或投递。

## 隔离运行与上线边界

[Wrangler 配置](../apps/telemetry/wrangler.jsonc)只用于本地，D1 ID 是占位符，`1.2.3` 是合成版本。不要将该配置直接部署。以下命令在仓库根目录运行。若已应用过早期草案的 `0001_daily.sql`，请为三条 Wrangler 命令指定同一个全新 `--persist-to` 目录，避免复用旧表结构。**先停止接收端，再启动报表端**，避免两个模拟进程争用 SQLite。

```sh
node --test test/telemetry*.test.mjs
npx wrangler@4.176.2 d1 migrations apply DB --local --config apps/telemetry/wrangler.jsonc --env ingest
npx wrangler@4.176.2 dev --local --ip 127.0.0.1 --config apps/telemetry/wrangler.jsonc --env ingest --test-scheduled
# Stop the ingest process before starting the reader.
npx wrangler@4.176.2 dev --local --ip 127.0.0.1 --config apps/telemetry/wrangler.jsonc --env reports
```

向本机 `/v1/daily` 发送上述示例时，将 `day` 换成当天 UTC 日期，每份新报告使用新的 UUID；原样重试不增加计数。报表端通过 HTTP Basic 验证读者，需提供仅限该端的 `REPORT_READERS` JSON 字符串：键为读者名，值含 `password`（至少 32 位随机 ASCII 字符）及 `products`（例如 `["camp"]`）。本地仅用临时测试值，放在已忽略的 `apps/telemetry/.dev.vars.reports`，不要写入命令行、代码或日志。缺少绑定时拒绝读取。

**生产放行与暂停。** 需另行确认发行地区、数据处理和真实用量预算。生产与演练必须使用不同的 D1、限流命名空间、域名和密钥。生产仅开放 HTTPS，接收端和报表端分别绑定 `ingest`、`reports`，后者再限制内部访问并独立配置 Worker Secret。应用[迁移](../apps/telemetry/migrations/0001_daily.sql)后，核对 UTC 00:05 的回执清理、按产品的发行白名单和权限。只有[受保护标签构建](release-and-updates.md#基础统计放行)显式放行的包才选用真实发送端。源码、开发包、CI 和候选预检不向生产投递。

紧急暂停某产品时仅从接收端 `RELEASES` 移除对应键，保留注册表项以便清理旧回执，不影响其他产品和已保存汇总。恢复时只加回核准的发行组合；已被 `403` 拒绝的报告不重放。关闭打包变量只影响后续版本，不会远程关闭已发布的客户端。

## Cloudflare 费用与容量

2026-12-29 核对的公开价格，美元。**按 Cloudflare 账户共享额度，不按产品重新赠送。** 一期只需要 Workers 和 D1，不需要分析引擎、队列或对象归档。

| 服务 | 免费版 | Workers Paid（账户每月 $5 起） |
|---|---|---|
| [Workers](https://developers.cloudflare.com/workers/platform/pricing/) | 10 万次请求/天，每次 10 ms CPU | 每月含 1,000 万次请求、3,000 万 CPU 毫秒；超出分别 $0.30/百万次、$0.02/百万 CPU 毫秒 |
| [D1](https://developers.cloudflare.com/d1/platform/pricing/) | 每天读 500 万行、写 10 万行，共 5 GB，[单库](https://developers.cloudflare.com/d1/platform/limits/) 500 MB | 每月含读 250 亿行、写 5,000 万行，含 5 GB，单库 10 GB；超出分别 $0.001/百万行、$1/百万行、$0.75/GB·月 |

当前 Camp 接收上限为每个活动日 10,000 份，另有[每个 Cloudflare 位置的近似限流](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)（每产品每分钟 120 次），两者不等于账户总额。下表是全产品容量情景，按 30 天、每份日报一次正常投递、平均 3 ms CPU、含索引和到期清理摊销共 8 行写入、每个回执含索引约 200 字节估算。假设查询、汇总存储和其他业务未用尽额度，不含重试或异常流量，**不是实测或费用上限**。

| 全部产品日报数/天 | Worker 请求/月 | D1 写入行/天 | 7 天回执约占 | 预计月费 |
|---:|---:|---:|---:|---:|
| 1,000 | 3 万 | 8,000 | 1.4 MB | $0 |
| 10,000 | 30 万 | 8 万 | 14 MB | $0，写入接近上限 |
| 100,000 | 300 万 | 80 万 | 140 MB | 约 $5 |

例如 Camp 每天 8,000 份、另一产品 5,000 份，正常投递仅 13,000 次，但预计写入 10.4 万行，已超过免费写额度。按产品看贡献，按账户查看实际 `rows_read`、`rows_written`、单库容量和 CPU。用量到达额度的 70% 时预警，优先控制异常产品；免费额度耗尽时允许统计缺失，不影响任何产品的正常使用。

[Workers Analytics Engine 预告价格](https://developers.cloudflare.com/analytics/analytics-engine/pricing/)为免费每天写 10 万点、查询 1 万次；付费每月含 1,000 万点、100 万次查询，超出分别 $0.25/百万点、$1/百万次查询。核价时官方注明暂未计费；它有[采样](https://developers.cloudflare.com/analytics/analytics-engine/sampling/)和[三个月保留期](https://developers.cloudflare.com/analytics/analytics-engine/limits/)，不作为一期去重依据。
