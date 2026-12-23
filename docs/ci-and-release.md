# CI 与发布规范

**现状：** [Gateway CI](../.github/workflows/ci.yml) 定义了 PR、`main` 推送和手动触发的检查。macOS 使用 Node 22.12 和 24 执行全量回归，在 Node 24 上从独立安装包运行 Chromium、WebKit；Windows 使用 Node 24 执行全量回归，Ubuntu 使用 Node 24 做构建、客户端可移植契约和模拟 Broker 测试。桌面候选按 Windows、macOS 的 x64 与 ARM64 分别在本机架构构建。以对应提交的实际运行结果为准，未运行不算通过。根包保持 `private: true`，不执行 `npm publish`，不创建 Release，也不自动部署到用户设备。

**正式发布（默认关闭）：** 独立的 [Camp Production](../.github/workflows/release.yml) 只处理受保护的 `vX.Y.Z` 标签。完成[一次性配置](release-and-updates.md#一次性配置)后，在 Windows 用[本机助手](release-and-updates.md#发布操作)发起发布。正常流程只在本机输入一次 SimplySign 验证码。四目标验签、实装和汇总完成后，Actions 自动公开 GitHub Release、发布 `rockfox-camp-cli` 到 npm `latest`，再上传并核对 R2/CDN。下文的「候选包」指内部验收制品，不是公开版本；`npm pack` 仍打包私有根包 `rockfox-camp`。

**更换签名电脑：** 使用[Windows 独立恢复入口](release-and-updates.md#新电脑恢复发布环境)。已在专用 `main` 检出时可运行 `npm.cmd run release:restore`。退出码 `2` 表示本机配置已恢复但发布条件未满足，不能据此打标签。

**CDN 预览：** `node scripts/production/cdn.mjs --dry-run` 离线列出 `rockfoxai-cdn` 桶内 Camp 正式版的公开 URL。真正上传只在 `production-cdn` 作业用 [Infisical OIDC](release-and-updates.md#infisical-与-r2) 授权，逐件核对后最后写入 `apps/camp/production/latest.json`。

## CLI 独立候选包

在根目录依次执行 `npm run pack:cli` 和 `npm run verify:cli`。第一步校验源文件，将运行模块、Portal、说明和许可打入 `dist/rockfox-camp-cli-<version>.tgz`。第二步在临时全局前缀中实际安装同一个包，核对两个命令、离线状态、模拟服务、管理页面与六个客户端，并验证卸载保留私有数据。自定义输出目录用 `npm run pack:cli -- --out DIR`，验证时用 `npm run verify:cli -- ARCHIVE`。这些命令不发布 npm 包或修改正式服务。

### 跨版本升级演练

分别从两份干净提交用 `npm run pack:cli -- --revision FULL_SHA` 制作归档，保留各自的 `.tgz.camp.json`。在目标版本的源码目录执行 `npm run verify:cli -- OLD_ARCHIVE NEW_ARCHIVE`。仅使用可信归档；演练会安装并执行两个包。要求提交和公共载荷摘要均不同、协议和状态代次兼容，允许尚未发版的两个提交使用同一版本号。Windows PowerShell 可用 `npm.cmd run pack:cli '--' '--revision' $SHA` 保留参数分隔符。

两个安装前缀共享一个临时用户目录。分别核对新旧 CLI 读到的实例、切换与回退计划，用装入版本目录的 Server 运行模拟供应商，注入激活失败，再演练正常升级、回退和卸载。损坏副本由剩下的新版安装负责修复及校验；最后移除新版，再由独立启动器执行 `--check`。逐字节比对密钥、账户、用量、客户端成员、Antigravity 选择和 HTTPS 身份及私有备份；Codex 配置与模型文件、VS Code 模型文件在原位置比对，不纳入服务备份。演练不调用真实认证、不改系统启动项，也不是签名 App 的版本覆盖安装。

升级基线必须能在目标架构自行建立私有运行目录。早期未发布的 `7b154cd` 在 Windows ARM64 上会卡在 PowerShell 的第一次命令执行，尚未建好服务就超时，不能作为该架构的可回退版本。[同一台托管机的对照](https://github.com/Yanhu007/rockfox-camp/actions/runs/50876809137/job/157037964966)中，`bfd8e2c` 的独立 STA 执行、权限和窗口检查已通过，旧归档仍在 `previous-cli` 超时。CI 使用未改写的 `bfd8e2c` 归档作共同基线，不修改历史包、不跳过 ACL 检查。旧版从未成功启动时，先安装包含修复的可信版本，在原状态目录执行 `doctor` 和 `setup`；不要删除数据或私自覆盖已有启动项。

## 公共载荷和发布清单

CLI 归档是两个产品共享的业务载荷。打包前统一文本换行为 LF，避免 npm 安装时改写 Windows 上的命令首行。包内 `package.json` 的 `camp` 字段记录源码提交、控制协议、整个状态目录的兼容代次、文件清单及其 SHA-256。兼容代次不是单个文件的版本号，无法安全回退的状态变更须提升 `STATE_FORMAT`。运行时的 `status --json` 可核对相同标识。原生启动器、Node 和平台依赖不计入共享摘要，由最终制品摘要覆盖。

`pack:cli` 同时写出同名 `.tgz.camp.json` 构建记录。Actions 使用 `GITHUB_SHA`；本地仅从干净提交制作候选时传 `--revision` 和完整提交 SHA。不传时记录为 `null`，可用于开发但不能汇总为发布清单。平台装配前核对归档、包名、命令和源码，解包后复算逐文件摘要。

在目标平台从对应制品安装并核验后，执行以下命令。`INSTALL_ROOT` 在 Windows 指安装目录，在 macOS 指 `.app` 目录。使用最终签名、时间戳或公证装订后的原始制品；文件变化后须重新验收和记录。

```sh
npm run release:record -- --app "$INSTALLER" --installed "$INSTALL_ROOT"
npm run --silent release:manifest -- --dir "$ARTIFACTS" --tag "$TAG" --revision "$SHA"
```

[记录工具](../scripts/release.mjs)核对安装包类型，从安装后的应用及其 Node 可执行文件读取目标架构，不把 NSIS 引导器的架构当成应用架构。在空的 `ARTIFACTS` 目录汇集一个 CLI、四个 [App 制品](product-plan.md#发布命名)和各自同名 `.camp.json`，再执行第二条命令。标准输出为 JSON；清单写到该目录之外。缺失、额外文件、重名、标签或版本不符、混用源码或公共载荷、制品被替换均阻止汇总。摘要和构建记录不能证明签名、来源或安装成功；这些命令不发布、不改标签。

### 候选依赖清单

`npm run verify:cli` 的默认单包验收和托管机 `npm run verify:bundle` 会在临时安装目录移除前生成 `dist/inventories/*.dependencies.json`。只读 CI 在对应作业成功后保留清单一天。按制品名、平台、源码提交、公共载荷与制品 SHA-256 对照，不把清单放入五制品汇总目录。双包演练不为旧基线出具本次清单，`--unpacked` 也不生成实装记录。

| 范围 | 记录依据 |
|---|---|
| CLI | 从实际全局安装目录执行离线 `npm sbom --omit=dev --sbom-format=cyclonedx`，只保留生产组件名称、版本及许可声明。记录验证平台与外部 Node 版本；npm 后续安装解析到的传递版本可能不同。 |
| App | 在目标系统读取安装后内置 Node 的版本和摘要。Windows 另核对实际 npm 生产组件和四个原生库的摘要；macOS 不附带 `node_modules`。按目标三元组用 `cargo metadata --locked --offline` 追踪桌面根包的普通依赖边，不含仅用于构建或开发的依赖。 |

[生成器](../scripts/inventory.mjs)不输出原始包管理器报告、作者、机器路径和下载地址。未识别的许可声明或缺失的依赖图节点会阻止生成。此文件是供审阅的组件清单，不等价于完整的二进制成分分析；不判断许可证是否兼容，也不替代第三方声明、签名、来源证明或发布审批。

### 渠道中断后的离线核对

先暂停后续发布和 CDN 更新。保留原制品、构建记录和标签，从已获授权的 npm 与 GitHub 界面取得同一版本的**最新**只读结果，整理为工作区外的 JSON。命令不会联网、读取凭据、发布或重试。不能确认的字段不能填成“不存在”。

```json
{
  "format": 1,
  "tag": "v0.1.0",
  "revision": "<完整源码提交>",
  "npm": null,
  "github": null
}
```

`null` 仅用于确已核实该版本或 Release 不存在的情况。正式发布不使用 `candidateTag`，[核对工具](../scripts/reconcile-release.mjs)仍可读取带该字段的旧快照。已存在时用以下字段替换相应的 `null`，不要复制完整响应或任何授权信息。

| 字段 | 内容 |
|---|---|
| `npm` | `{ "name": "rockfox-camp-cli", "version": "0.1.0", "dist": { "integrity": "sha512-…" }, "dist-tags": { "latest": "0.1.0" } }`。用实际版本的完整性值和当前标签映射，不以版本号相同代替文件一致。 |
| `github` | `{ "tag_name": "v0.1.0", "tagCommit": "<标签指向的提交>", "draft": false, "prerelease": false, "assets": [] }`。`tagCommit` 使用解析标签后的实际提交，不填分支名。`assets` 列出该次发布的全部 App 安装包，每项保留 `name`、`size`（字节）、`state` 和 `digest`（`sha256:…`）。不列源码包和另行审核的证明附件。 |

```sh
npm run --silent release:reconcile -- --dir "$ARTIFACTS" --tag "$TAG" --revision "$SHA" --snapshot "$SNAPSHOT"
```

[核对命令](../scripts/reconcile-release.mjs)首先重验五份本地制品。退出码 `1` 表示输入、标签、资产状态或摘要冲突，停止处理，不覆盖制品、不移动标签。退出码 `2` 表示保持暂停：`not-staged` 表示两端均无该版本，`incomplete` 列出缺失目标，`hold` 表示两端状态不一致。只有 GitHub 草稿、尚未发布 npm 时，`incomplete` 列出 `cli` 是预期结果，不要为得到旧流程的 `awaiting-approval` 而提前发布。每次处理后重新获取快照。

只有两边均可见且完整性一致时返回 `visible-on-both`（退出码 `0`）。这不是发布许可，离线快照不能证明线上现状、签名、来源或审批。CI 使用合成归档和渠道结果演练，不接触真实发布端点。

## 桌面开发版

在目标系统与架构上使用独立 Node.js、npm、系统 `tar` 和 rustup。仓库[锁定 Rust 工具链](../rust-toolchain.toml)，避免 Cargo 中间目录布局变化导致 Tauri 将运行资源复制到程序目录之外。升级工具链时须从空构建目录重验 `runtime/` 及实际启动。Windows 需要 MSVC、Windows SDK 和 WebView2；macOS 需要 Xcode 命令行工具及 WKWebView。开发构建不要求安装全局 Camp CLI 或 Tauri CLI。根目录安装开发依赖后执行：

```sh
npm run build:desktop
cargo test --locked --manifest-path apps/desktop/Cargo.toml
npm run verify:desktop
```

[装配脚本](../scripts/stage-desktop.mjs)从本轮 CLI 归档解出 Server、Portal 和命令入口，带上构建时使用的独立 Node。Windows 按锁文件安装生产依赖，macOS 不装仅用于 Windows 的 Broker。生成的资源在 `apps/desktop/gen/`，调试程序在 `apps/desktop/target/debug/`。手动使用时保留同目录的 `runtime/`；不要将调试目录注册为登录启动项。

Windows App 与新建的托管服务副本共用[原生依赖筛选](../packages/bootstrap/dependencies.mjs)。保留包内 JS、许可与声明，MSAL 只复制目标架构的运行库、Node 插件和 DPAPI 插件，另保留本机 keytar。装配、打包前和实装记录时核对实际文件清单和 PE 架构，拒绝遗漏、多余或架构错误的原生库。macOS 的业务运行目录不应包含 Windows 原生依赖。更新依赖布局时需一并复核文件名、架构、许可和装载行为。

Cargo 增量复制资源不会清除旧文件。如果开发构建报 `Unexpected native dependency`，先核对文件来源，在空的开发构建目录重建并重新验收。不要清理用户服务目录，或改动已签名的安装包。通过此检查不代表已完成再分发许可审查、代码签名或公证。

[原生窗口验收](../test/verify-desktop.mjs)需要交互式桌面。单独的测试驱动复用正式窗口构造及运行资源，不随应用分发。它在临时用户目录中验证无服务时不写状态、协议不兼容时禁止启动、另一个入口已启动时复用服务、打开工作台和客户端页、退出窗口后 Server 仍可用。只使用模拟供应商，不验证真实登录、上游或安装包签名。不要在开发者的默认目录直接运行 `serve` 代替该检查。

桌面应用使用 Tauri 单实例插件（Rust ≥ 1.94）。Windows 左键显示原窗口，右键打开托盘菜单；macOS 菜单栏使用营火轮廓模板，点击显示菜单。关闭窗口只隐藏，菜单的「退出桌面应用」不停止 Server。CI 的 `desktop` 作业在 Windows 和 macOS 构建并运行上述验证。测试使用独立的实例标识，实际启动第二个进程，检查原窗口恢复且保留所在页面；不替代系统菜单的人工指针、键盘和辅助功能验收。

应用打开期间，[状态监视器](../apps/desktop/monitor.mjs)通过私有控制通道读取菜单摘要，没有对外监听端口。监视器随桌面应用退出，不承载任务、供应商或同步循环。它在成员变化时及每分钟复检个人列表，展开菜单不会启动探测。点击任务按原 ID 定位，重启只打开确认页。授权及安装外链只允许注册表登记的 HTTPS 页面，交给系统浏览器打开。服务停止或实例变化时撤销原工作台的导航许可，回到本地恢复页，不自动启动或重放操作。

`verify:desktop` 还通过模拟安装器在下载 50% 时暂停，核对原生菜单和窗口里的同一任务、完成通知、单次新建会话、服务停止和手动重连。通知由测试接收器记录，不向开发设备发送系统通知。实际可见性、系统权限和签名后的应用名称须在安装后另验。

### 原生窗口响应取样

在空闲的交互式测试桌面运行 `npm run verify:desktop -- --timings`（Windows PowerShell 用 `npm.cmd run verify:desktop '--' '--timings'`）。程序会反复切换页面、隐藏并还原测试窗口。四个桌面作业在构建安装器前执行此项。使用真实 WebView 和调试驱动，先预热两轮，再取 20 轮，分别报告第 19 个从快到慢的耗时和参考目标；共享运行器的时延用于观察，不作为正式设备达标的依据。

取样前先验证最小化还原、125% 缩放和恢复原比例，核对同一页面与横向溢出。菜单计时从派发原生菜单命令开始，在「请求诊断」与「系统信息」间交替切换；还原计时从已确认隐藏后派发「打开」开始。终点要求原文档仍在、窗口可见且未最小化，页面标题已布局、导航和正文一致、无加载占位、刷新按钮可命中，并通过两次动画帧回调。另报原生派发耗时用于定位，不能用它代替或直接从完整 P95 中扣除。未就绪、整页重载或样本不足都视为失败。该指标不含冷启动、系统弹出菜单前的指针操作或人工输入时间。

### 混装与跨入口任务

构建桌面候选并安装 Playwright Chromium 后执行 `npm run verify:coexistence`。开发机只在两个不同的临时目录内分别按 CLI → App 和 App → CLI 的顺序部署：CLI 从 `.tgz` 安装到独立全局前缀，App 使用未注册到系统的 Release 程序及资源。CI 的 `verify:bundle` 则实际使用 NSIS 或 DMG。两种顺序都先启动正式桌面程序检查工作台会话，再用独立的原生驱动和已安装的运行资源核对交互，不向正式程序注入测试接口。

应用进程的测试 PATH 不包含外部 Node 或 npm。开发驱动以 `--menu-only` 启动，验证窗口初始隐藏、打开设置和返回恢复页。设置页两个开关用替代系统接口验证，不修改测试者的真实登录项。混装演练卸载 CLI 后重开桌面应用，或卸载 App 后用已安装 CLI 查询客户端目录，分别核对本机密钥未改变。

首个入口提供 Server 代码，测试注入临时数据目录、模拟供应商、安装器和终端。已安装的 CLI 预览并执行 Codex CLI 接入，原生菜单和工作台按任务 ID 查看 50% 进度，独立 Chromium 从 CLI 给出的地址进入同一任务。浏览器显示完成，退出桌面应用后再从 CLI 执行 `jobs watch`；核对服务实例、任务 ID、下载和会话次数。真实上游、客户端安装和签名验证不在此演练内。

跨版本混装用 `npm run verify:coexistence -- --upgrade-from OLD_ARCHIVE`。目标 App 和 CLI 必须从同一份带完整提交标识的归档构建，旧归档须带[独立构建记录](#跨版本升级演练)。Windows PowerShell 使用 `npm.cmd run verify:coexistence '--' '--upgrade-from' $OLD_ARCHIVE`。四个桌面 CI 作业改用 `verify:bundle`，从实际安装资源执行同一演练。

旧 CLI 启动托管服务，App 内置 Node 核对实例并生成升级计划，原生窗口在升级前后分别打开工作台；旧 CLI 和 App 必须给出相同的回退计划。切换与回退使用各自安装包的正式模块，测试仅替换服务拉起方式以注入模拟供应商。移除旧 CLI 和 App 后，新 CLI 仍须查到原端口上的回退实例并能读取目录。这验证共享 Server 的升级与回退，不代表完成 App 安装器覆盖升级、签名或用户授权。

查看原生作业时分别核对窗口取样与安装结果。只有 `App upgrade, CLI rollback and service survival` 以及两种安装顺序的 `installed candidate verified` 均出现，且整个作业成功，才记录该目标的实装升级通过；不以构建成功或仅有预热数据替代。[Windows ARM64 示例](https://github.com/Yanhu007/rockfox-camp/actions/runs/50881970612/job/157055887725)。

## 持续集成

`payload` 只生成一次当前 CLI 归档和构建记录，供同一工作流的其他作业下载，保留一天。固定的 `CAMP_UPGRADE_BASE` 在单独的检出目录核对源码并单独打包，只作为测试输入，不能用作本次候选。`gateway` 在临时全局前缀安装当前归档，Windows 和 macOS 的 Node 24 作业另做[跨版本升级演练](#跨版本升级演练)，浏览器检查也读取实际安装目录。`desktop` 使用 `npm run stage:desktop:from-cli` 核对并解包同一份当前载荷，不再重新打包 CLI。工作流只申请 `contents: read`，检出不保留 Git 凭据；不向外部 PR 提供签名、npm 或发布凭据。

`npm run bundle:desktop` 使用锁定的开发依赖 Tauri CLI 从已装配的资源构建**未签名的测试候选**，输出到 `dist/`，不是可分发版本。开发机可在 `npm run build:desktop` 后执行该命令，再运行 `node test/verify-desktop-package.mjs --unpacked` 检查解包前的 Release 程序，不注册安装。`npm run verify:bundle` 仅用于一次性 GitHub 托管运行器：Windows 安装当前用户 NSIS 后卸载，macOS 挂载 DMG 并复制 `.app` 到临时目录。两者核对实际目标、内置 Node 和公共载荷，用模拟 Server 观察到已安装应用成功读取受会话保护的工作台状态。通过内置 Node 执行 `doctor`，Windows 要求 MSAL 原生 Broker 报告可用，macOS 不加载 Broker；不读取账户或登录。未签名安装包不上传；签名、公证、许可和完整升级验收单独跟踪。

| 时机 | 检查内容 | 通过条件 |
|---|---|---|
| PR | 按[测试规范](engineering-handbook.md#测试规范)选择回归场景；代码变更执行干净安装、全量测试、构建和打包预览 | 相关平台通过，包内容符合预期。纯文档变更检查链接、命令和平台描述 |
| 合入 `main` | 在干净工作区重复代码检查，并从实际安装包验证入口和资源 | 不依赖源码目录或其 `node_modules` |
| 正式标签 | 核对版本、源码与主线 CI，签名后对同一批文件做实装与回退检查 | 授权维护者发起发布，四目标有效才自动交付；不再等待草稿审批 |

建议矩阵覆盖 macOS、Windows，包含声明的最低 Node 版本和当前支持的 LTS。自动化只使用模拟账户、模拟上游和临时目录，不读取真实凭据、不调用 `login-*`、不连接真实计费服务、不写桌面配置。PR 检查只需仓库只读权限，不持有发布凭据。

在仓库根目录执行，每步失败立即停止并保留脱敏原因：

```sh
npm ci
npm test
npm run build
npm pack --dry-run
npx --no-install playwright install --only-shell chromium webkit
npm run test:browser
```

`npm ci` 按锁文件安装，不能用 `--ignore-scripts` 的结果宣称原生 Broker 可用。`prepack` 会调用构建，但不会运行测试。[构建脚本](../build.mjs)检查根目录 `.mjs`、`admin/app.js`、列出的 `admin/modules/*.js` 的语法及必需资源，不生成 `dist/`，不验证浏览器能否加载模块。需要机器读取归档清单时用 `npm pack --dry-run --json --foreground-scripts=false`，避免构建输出混入 JSON。

POSIX 权限位断言不在 Windows 上执行；Windows 的文件权限必须另行检查实际 ACL。模拟 Broker 测试通过不代表真实 Windows 登录成功。

### 可选：真实 macOS ARM64 客户端制品

经授权后在源码根目录执行 `node test/verify-client-artifacts.mjs --confirm-download`，可在末尾指定单个客户端 ID。全量约 2 GB，不在普通测试和 CI 中运行。每个制品复用正式下载、摘要、签名和安装代码，目标为独立临时目录，检查发布结果后清理。不启动桌面程序、不写入真实应用目录、不需要账户。

本轮通过：ChatGPT 26.1215.41732、Claude 19.39161.4、VS Code 1.151.1、Antigravity App 2.42.0、`agy` 1.6.1。版本或来源变化后重新验收；安装成功不证明原生调用、组织授权或其他平台通过。

## 制作与检查候选包

1. 按 SemVer 区分修复、兼容新增和破坏性变更；版本变更应同时更新 `package.json` 的 `version` 和 `package-lock.json` 的 `version`、`packages[""].version`。即使在 `0.x` 阶段也要单列不兼容变更和迁移、恢复方式。从包含这些变更且评审通过的干净提交打包。
2. 核对 `npm pack --dry-run` 清单。当前 `files` 选择根目录 `*.mjs`、`admin/`、`docs/*.md` 和 `README.md`，另有 npm 自带的 `package.json`。确认包含 CLI、Broker worker、全部后台资源和 README 引用的本地文档，不包含私有状态、日志、配置、备份、测试样本或临时脚本。
3. 使用空的仓库外目录打包。以下是 macOS 终端示例，从仓库根目录执行；逐步确认成功后继续。不要在真实用户环境启动候选服务来替代隔离检查。

```sh
OUT="$(mktemp -d)"
VERSION=$(node -p "require('./package.json').version")
ARCHIVE="$OUT/rockfox-camp-$VERSION.tgz"
npm pack --pack-destination "$OUT"
tar -tzf "$ARCHIVE"
shasum -a 256 "$ARCHIVE"
```

核对实际归档清单和摘要后，安装**同一个包**到独立前缀：

```sh
npm install --prefix "$OUT/verify" "$ARCHIVE"
PKG="$OUT/verify/node_modules/rockfox-camp"
(
  cd "$PKG" &&
  npm run build &&
  node cli.mjs help
)
npm run test:browser -- "$PKG"
```

`test/` 不在安装包内，浏览器驱动从源码运行，传入 `"$PKG"` 时只加载已安装的网关及其后台资源。Playwright 仅作为开发依赖。Windows 使用同一份 `.tgz` 和独立前缀，摘要用 `Get-FileHash -Algorithm SHA256` 核对。源码的 `package-lock.json` 不随包交付，安装时仍需解析传递依赖并为目标平台安装原生模块，不要分发已安装的 `node_modules`。

**后台验收另行执行。** 从安装包的 `server.mjs` 导入 `startGateway`，注入临时 `home`、`directory`、`env`、`port: 0` 和模拟供应商。逐页核对七页的标题和关键操作、模块加载与运行错误，特别是 `/admin/shared/capabilities.mjs`（来自包根目录）及 `/admin/modules/` 的脚本。按[界面与回归判据](engineering-handbook.md#测试规范)记录浏览器、视口、交互方式和未验证范围。仅有资源 HTTP 200、历史截图或测试总数，不能作为整套功能通过的依据。

## 交付与撤回

| 交付记录 | 必填内容 |
|---|---|
| 身份 | 正式版本、源提交、标签 `vX.Y.Z`、文件名和 SHA-256；标签、源码版本与候选包一致 |
| 用户影响 | 改动、受影响的供应商/协议/客户端、默认行为变化、迁移步骤、是否需要重启 |
| 验收 | 各平台和 Node 版本的通过、失败、跳过或未验证范围；区分模拟测试、实机 Broker、合成推理和原生客户端 |
| 恢复 | 上一个已验证包及摘要、状态兼容性、[升级与回滚步骤](deployment.md#升级与回滚) |

涉及真实授权或推理的验收由获授权人员按[部署手册](deployment.md#验收)执行。不以健康检查、目录返回或单个平台通过来证明跨平台可用。若目标平台的必需检查未通过，暂停该范围的发布。

正式工作流仅发布经过验证的 `rockfox-camp-cli` 归档，不发布私有根包。不要重新打包替换已验收的制品。按[中断和撤回流程](release-and-updates.md#发布续跑与撤回)处理部分成功，修复使用新版本号，不覆盖原包或移动既有标签。
