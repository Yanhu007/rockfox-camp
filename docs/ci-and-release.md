# CI 与发布规范

**普通分支推送、合入 `main` 和 PR 均不自动运行工作流。** 只有新建正式标签才会自动触发 App 工作流。以实际运行结果为准，未运行不算通过。

**网关按需验证：** 进入 [Actions → Gateway Checks](https://github.com/Yanhu007/rockfox-camp/actions/workflows/ci.yml)，选择 **Run workflow** 和分支，再选 `macos`、`windows`、`ubuntu` 或 `all`。这个[只读工作流](../.github/workflows/ci.yml)使用 Node 24，不构建桌面安装包，不签名或发布。macOS 和 Windows 执行全量回归，macOS 还从独立安装包运行 Chromium、WebKit；Ubuntu 做构建、客户端可移植契约和模拟 Broker 测试。App 和 npm 发版都不等待这项手动检查。

**App 正式发布（默认关闭）：** 先将版本提交合入受保护的 `main`，完成[一次性配置](release-and-updates.md#一次性配置)后，推送指向最新提交的带注释 `vX.Y.Z` 标签。[Camp App Production](../.github/workflows/release.yml) 核对版本与主线，独立 Windows 作业验证双架构的来源，通知持证人在 [Infisical 授权一次](release-and-updates.md#发布操作)。四目标验签、实装和汇总完成后，Actions 自动公开 GitHub Release，再上传并核对 R2/CDN。App 使用本次构建的内部 CLI 归档，不依赖 npm 上的同名包。

**CLI 发布（暂缓）：** [Camp CLI · npm](../.github/workflows/release-npm.yml) 只接受受保护 `main` 上的手动请求，使用[独立开关、授权和归档](release-and-updates.md#cli-独立发布)。`npm pack` 仍只在本地打包，不能替代发布。

**换机：** 授权只需要浏览器、Infisical 账号和手机。需要在新 Windows 电脑发起标签时再用[工具恢复入口](release-and-updates.md#新电脑恢复发布环境)。退出码 `2` 表示工具已恢复但发布条件未满足，不能据此打标签。

**CDN 预览：** `node scripts/production/cdn.mjs --dry-run` 离线列出 `rockfoxai-cdn` 桶内 Camp 正式版的公开 URL，不读取历史、不删除。真正上传只在 `production-cdn` 作业用 [Infisical OIDC](release-and-updates.md#infisical-与-r2) 授权，逐件核对后写入并回读 `apps/camp/production/latest.json`，然后[只保留当前和上一成功版本](release-and-updates.md#r2-版本目录与清理)。清理以源站逐键回读和 `CDN retention` 日志为准，不以公网缓存命中判断。

**发布性能：** [实测基线及分阶段方案](release-performance.md)按实际 Runner 占用计时，不计机器排队。Windows 双架构在签名前构建阶段打包未签名 NSIS 安装器，当场完成完整实装、升级、回滚验收并生成原生依赖清单，连同主程序和运行时一起纳入来源证明；`sign-windows` 完成批签并逐件 SignTool 验签（应用、卸载器、安装器）后，直接生成最终收据与清单并进入汇总、GitHub Release 和 CDN，不再在签后另起 `verify-windows` 作业。

## CLI 独立候选包

在根目录依次执行 `npm run pack:cli` 和 `npm run verify:cli`。第一步校验源文件，将运行模块、Portal、说明和许可打入 `dist/rockfox-camp-cli-<version>.tgz`。第二步在临时全局前缀中实际安装同一个包，核对 `rockfox-camp` 单一命令、离线状态、模拟服务、管理页面及七个客户端目录项（包含 Claude Code），并验证卸载保留私有数据。自定义输出目录用 `npm run pack:cli -- --out DIR`，验证时用 `npm run verify:cli -- ARCHIVE`。这些命令不发布 npm 包或修改正式服务。

### 跨版本升级演练

分别从两份干净提交用 `npm run pack:cli -- --revision FULL_SHA` 制作归档，保留各自的 `.tgz.camp.json`。在目标版本的源码目录执行 `npm run verify:cli -- OLD_ARCHIVE NEW_ARCHIVE`。仅使用可信归档；演练会安装并执行两个包。要求提交和公共载荷摘要均不同、协议和状态代次兼容，允许尚未发版的两个提交使用同一版本号。Windows PowerShell 可用 `npm.cmd run pack:cli '--' '--revision' $SHA` 保留参数分隔符。

两个安装前缀共享一个临时用户目录。分别核对新旧 CLI 读到的实例、切换与回退计划，用装入版本目录的 Server 运行模拟供应商，注入激活失败，再演练正常升级、回退和卸载。损坏副本由剩下的新版安装负责修复及校验；最后移除新版，再由独立启动器执行 `--check`。逐字节比对密钥、账户、用量、客户端成员、Antigravity 选择和 HTTPS 身份及私有备份；Codex 配置与模型文件、VS Code 模型文件在原位置比对，不纳入服务备份。演练不调用真实认证、不改系统启动项，也不是签名 App 的版本覆盖安装。

升级基线必须能在目标架构自行建立同一布局的私有运行目录。原基线 `bfd8e2c` 属于旧品牌目录、双命令和旧启动器，不能作为新版的回退目标。网关与 App 工作流统一固定到首个采用新目录和单一命令的 `7dc41f1`，使用其独立构建的原始归档，不修改历史包、不跳过 ACL 或载荷核验。切换前的用户按[独立切换方案](camp-naming.md)处理，不要将原状态交给新版演练。

## 公共载荷和发布清单

CLI 归档是 Camp CLI 与桌面 App 共用的业务载荷。打包前统一文本换行为 LF，避免 npm 安装时改写 Windows 上的命令首行。包内 `package.json` 的 `camp` 字段记录源码提交、控制协议、整个状态目录的兼容代次、文件清单及其 SHA-256。兼容代次不是单个文件的版本号，无法安全回退的状态变更须提升 `STATE_FORMAT`。运行时的 `status --json` 可核对相同标识。原生启动器、Node 和平台依赖不计入共享摘要，由最终制品摘要覆盖。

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

App 中断时暂停后续 App 发布和 CDN 更新。保留原制品、构建记录和标签，从 GitHub 获取本次标签和安装包的**最新**只读结果，整理为工作区外的 JSON。命令不会联网、读取凭据、发布或重试。不能确认的字段不能填成“不存在”。

```json
{
  "format": 2,
  "channel": "app",
  "tag": "v0.1.0",
  "revision": "<完整源码提交>",
  "github": null
}
```

`null` 仅用于确已核实 Release 不存在的情况。否则填入 `{ "tag_name": "v0.1.0", "tagCommit": "<标签指向的提交>", "draft": false, "prerelease": false, "immutable": true, "assets": [] }`，使用线上实际值。`assets` 仅列 App 安装包，每项保留 `name`、`size`（字节）、`state` 和 `digest`（`sha256:…`）。证明附件另行核对，不复制授权信息。

```sh
npm run --silent release:reconcile -- --dir "$ARTIFACTS" --tag "$TAG" --revision "$SHA" --snapshot "$SNAPSHOT"
```

[核对命令](../scripts/reconcile-release.mjs)首先重验内部归档和四个安装包。退出码 `1` 表示输入、标签、资产状态或摘要冲突，停止处理，不覆盖制品、不移动标签。退出码 `2` 表示保持暂停：`not-staged` 表示尚无 Release，`incomplete` 列出缺失的安装包，`hold` 表示还不是不可变正式版。

只有不可变正式版的四个安装包均匹配时才返回 `app-published`（退出码 `0`），不代表 CDN 已切换或已取得发布许可。旧版 `format: 1` 双渠道历史快照仍按原有 `visible-on-both` 规则核对，不能用于判断当前 App 是否放行。

## 桌面开发版

在目标系统与架构上使用独立 Node.js、npm、系统 `tar` 和 rustup。仓库[锁定 Rust 工具链](../rust-toolchain.toml)，避免 Cargo 中间目录布局变化导致 Tauri 将运行资源复制到程序目录之外。升级工具链时须从空构建目录重验 `runtime/` 及实际启动。Windows 需要 MSVC、Windows SDK 和 WebView2；macOS 需要 Xcode 命令行工具及 WKWebView。开发构建不要求安装全局 Camp CLI 或 Tauri CLI。

### 与正式版并行运行

首次在工作树根目录运行 `npm ci`，然后执行：

```sh
npm run dev:desktop
```

[启动器](../scripts/dev-desktop.mjs)构建并打开 **Rockfox Camp Dev**，不执行安装器。识别窗口中的 **DEV** 和「Dev 测试环境」提示，在「供应商连接 → 添加账户 → Agnes」手动输入开发用 API Key。添加和刷新只访问 Agnes 模型目录；「测试推理」会实际调用上游，可能消耗额度。不会导入正式版账户，也不使用 `gh` 或 M365 Broker。

构建完成后，也可直接打开当前工作树的 `apps/desktop/target/debug/rockfox-camp-dev`（Windows 加 `.exe`），不必每次重新编译。直接启动时，开发窗口通过内置 Node 运行同一份开发服务，按工作树核对实例，窗口进程退出时通过管道关闭自己启动的服务。不要单独复制这个程序，它依赖当前工作树和旁边的 `runtime`。更改桌面壳或内置资源后，仍用 `npm run dev:desktop` 重建。

[开发窗口](../apps/desktop/examples/dev.rs)与 [Dev 服务](../scripts/dev-environment.mjs)按工作树区分。首次启动由系统分配空闲回环端口，保存到 `State/dev-port`，之后复用该端口。端口被占用时停止启动，不改地址或停止其他程序。Windows 使用 `%LOCALAPPDATA%\Rockfox\Camp Dev\<工作树标识>\`，macOS 使用 `~/Library/Application Support/Rockfox/Camp Dev/<工作树标识>/`。`State` 中的网关密钥、账户、客户端列表、缓存和日志独立；Agnes 系统凭据也按状态目录隔离。Dev 不更改登录启动项、不检查正式更新。

**两版共用本机客户端的实际配置。** 在 Dev 的「客户端接入」添加或配置已安装的客户端，核对目标，确认后备份并写入。Codex 与 Codex CLI 共用同一份配置。切换网关、重启运行中的应用需要额外确认。Dev 不在后台同步客户端文件，退出也不会自动切回正式版。要恢复，通过正式版的「配置」或「检查并修复」选择正式版网关并确认写入。VS Code 还需在当前模型组更新原生 API Key，使用目标版本数据目录中的 `vscode.key`，不要填写 Agnes 密钥。

关闭窗口只隐藏到托盘或菜单栏。再次运行同一命令可唤回窗口。选择「退出 Rockfox Camp Dev」会一并关闭本次开发服务，保留独立数据。修改代码后先退出 Dev 再重新运行。移除开发密钥请先在 Dev 内删除账户；直接删除目录不能清除系统凭据。**不要直接运行普通调试程序或只设置 `ROCKFOX_CAMP_HOME`**：两者都不能隔离正式版单实例和服务启动行为。

### 通用构建与窗口回归

根目录安装开发依赖后执行：

```sh
npm run build:desktop
cargo test --locked --manifest-path apps/desktop/Cargo.toml
npm run verify:desktop
```

[装配脚本](../scripts/stage-desktop.mjs)从本轮 CLI 归档解出 Server、Portal 和命令入口，带上构建时使用的独立 Node。Windows 按锁文件安装生产依赖，macOS 不装仅用于 Windows 的 Broker。生成的资源在 `apps/desktop/gen/`，调试程序在 `apps/desktop/target/debug/`。手动使用时保留同目录的 `runtime/`；不要将调试目录注册为登录启动项。

Windows App 与新建的托管服务副本共用[原生依赖筛选](../packages/bootstrap/dependencies.mjs)。保留包内 JS、许可与声明，MSAL 只复制目标架构的运行库、Node 插件和 DPAPI 插件，另保留本机 keytar。装配、打包前和实装记录时核对实际文件清单和 PE 架构，拒绝遗漏、多余或架构错误的原生库。macOS 的业务运行目录不应包含 Windows 原生依赖。更新依赖布局时需一并复核文件名、架构、许可和装载行为。

Cargo 增量复制资源不会清除旧文件。如果开发构建报 `Unexpected native dependency`，先核对文件来源，在空的开发构建目录重建并重新验收。不要清理用户服务目录，或改动已签名的安装包。通过此检查不代表已完成再分发许可审查、代码签名或公证。

[原生窗口验收](../test/verify-desktop.mjs)需要交互式桌面。单独的测试驱动复用正式窗口构造及运行资源，不随应用分发。它在临时用户目录中验证无服务时不写状态、协议不兼容时禁止启动、另一个入口已启动时复用服务、打开工作台和客户端页、退出窗口后 Server 仍可用。只使用模拟供应商，不验证真实登录、上游或安装包签名。不要在开发者的默认目录直接运行 `serve` 代替该检查。

桌面应用使用 Tauri 单实例插件（Rust ≥ 1.94）。Windows 左键显示原窗口，右键打开托盘菜单；macOS 菜单栏使用营火轮廓模板，点击显示菜单。关闭窗口只隐藏，菜单的「退出桌面应用」不停止 Server。App 标签工作流的 `windows` 和 `macos` 作业在原生架构上运行上述验证。测试使用独立的实例标识，实际启动第二个进程，检查原窗口恢复且保留所在页面；不替代系统菜单的人工指针、键盘和辅助功能验收。

应用打开期间，[状态监视器](../apps/desktop/monitor.mjs)通过私有控制通道读取菜单摘要，没有对外监听端口。监视器随桌面应用退出，不承载任务、供应商或同步循环。它在成员变化时及每分钟复检个人列表，展开菜单不会启动探测。点击任务按原 ID 定位，重启只打开确认页。授权及安装外链只允许注册表登记的 HTTPS 页面，交给系统浏览器打开。服务停止或实例变化时撤销原工作台的导航许可，回到本地恢复页，不自动启动或重放操作。

`verify:desktop` 还通过模拟安装器在下载 50% 时暂停，核对原生菜单和窗口里的同一任务、完成通知、单次新建会话，以及服务停止后由测试驱动重新启动、恢复页自动重连。通知由测试接收器记录，不向开发设备发送系统通知。实际可见性、系统权限和签名后的应用名称须在安装后另验。

### 桌面应用更新验收

调试版和[隔离安装驱动](../test/desktop-environment.mjs)不连接正式更新源。`npm run stage:desktop` 后执行 `cargo test --locked --manifest-path apps/desktop/Cargo.toml --lib updates::`。测试从[公开签名样本](../test/fixtures/updates)核验指针、清单和四架构选择，使用临时目录演练缓存、代次冲突、提醒和重开核对，不接触签名私钥。

需要校验真实文件时，把样本 `updater.json` 对应的两份 EXE 和两份 `.app.tar.gz` 放入隔离目录，仅为该测试进程设置 `CAMP_TEST_UPDATE_ASSETS` 为其绝对路径。加 `-- --nocapture` 查看四份文件的 Tauri 验签和 Mac 归档解包结果。此步骤不运行安装器，不是签名覆盖安装。

**macOS 离线覆盖演练**：在独立目录放入从已核验的旧版同架构 DMG 复制的 `Rockfox Camp.app`、同一新批次的签名 `latest.json`、`release.json`、`updater.json` 和 `Rockfox-Camp-<新版本>-macos-<架构>.app.tar.gz`。不要执行旧版或改动清单。装配当前源码的桌面资源后执行：

```sh
CAMP_TEST_MAC_UPDATE='/absolute/path/to/snapshot' cargo test --locked --manifest-path apps/desktop/Cargo.toml --lib updates::tests::install_signed_mac_update_on_disposable_copy -- --ignored --exact --nocapture
```

[验收程序](../apps/desktop/src/updates/tests.rs)只读输入，目标固定为新建临时目录内的副本。它使用模拟的应用上下文和真实的更新器，核对签名指针、清单、更新归档、可写位置、Apple 身份及 Gatekeeper，验证损坏包不替换旧版，再覆盖副本并复核签名、版本和服务载荷。不会启动第二个正式 App，也不代替从菜单确认、自动重开、进程交接和重新登录。

已装配桌面资源且备好 Playwright Chromium 和 WebKit 后，执行 `npm run verify:desktop -- --settings`，在原生窗口验收前用两种引擎验证设置页和恢复页。模拟更新、启动项和服务操作；核对键盘焦点、推迟提醒、暂停、断网、服务繁忙、旧版交接确认和未知占用。下载完成不能自动聚焦「重启并更新」，也不能抢走用户已移到别处的焦点。混装驱动默认只需 Chromium。

macOS 的 WebKit 可能按系统键盘偏好跳过按钮。驱动先在独立页面探测 Tab，跳过按钮时改用 Option+Tab；两种方式都要求实际按键能从「检查更新」到「下载更新」、从「取消」到「确认执行」。不修改系统偏好。原生 WKWebView 另核对桌面设置中的 Microsoft 365 平台提示和工作台中禁用的添加入口。

`npm run verify:cli` 的单包演练还覆盖同目录联合更新、前台和忙时拒绝、安装失败恢复、停服升级与回退。跨目录另用 `node test/verify-legacy-update.mjs OLD_ARCHIVE`，只接受可信的 `0.1.4` 之前的内部 CLI 归档及其 `.camp.json`，搭配已装配的新版桌面资源。在临时用户目录用独立进程和动态端口验证旧版载荷、实际进程退出、失败恢复、原端口启动及新旧状态隔离。供应商和登录项使用替身，不运行系统安装器。

**Windows 安装器**：本机候选和云签名工程使用[同一份 NSIS 钩子](../apps/desktop/installer.nsh)。无参数启动自动安装并打开 Camp；应用内更新由 Tauri 的 `/P /UPDATE /R /ARGS` 负责重开和传参，不重复启动。显式 `/P` 或 `/S` 不带 `/R` 时不打开应用，保留实装驱动的 `/S /NS /D=…` 行为。

在 Windows 上运行 `npm run bundle:desktop` 后执行 `node test/verify-windows-installer.mjs`。驱动使用本次生成的 Tauri 页面、参数解析和启动回调，替换系统登记、文件部署和应用载荷，在临时目录观察可见控件及实际启动次数。不执行正式安装包，不读写本机 Camp 安装项。签名包在真实桌面上的覆盖安装另按 W5 验收。

### 原生窗口响应取样

在空闲的交互式测试桌面运行 `npm run verify:desktop -- --timings`（Windows PowerShell 用 `npm.cmd run verify:desktop '--' '--timings'`）。程序会反复切换页面、隐藏并还原测试窗口。四个桌面作业在构建安装器前执行此项。使用真实 WebView 和调试驱动，先预热两轮，再取 20 轮，分别报告第 19 个从快到慢的耗时和参考目标；共享运行器的时延用于观察，不作为正式设备达标的依据。

取样前先验证最小化还原、125% 缩放和恢复原比例，核对同一页面与横向溢出。菜单计时从派发原生菜单命令开始，在「请求诊断」与「系统信息」间交替切换；还原计时从已确认隐藏后派发「打开」开始。终点要求原文档仍在、窗口可见且未最小化，页面标题已布局、导航和正文一致、无加载占位、刷新按钮可命中，并通过两次动画帧回调。另报原生派发耗时用于定位，不能用它代替或直接从完整 P95 中扣除。未就绪、整页重载或样本不足都视为失败。该指标不含冷启动、系统弹出菜单前的指针操作或人工输入时间。

### 混装与跨入口任务

构建桌面候选并安装 Playwright Chromium 后执行 `npm run verify:coexistence`。开发机只在两个不同的临时目录内分别按 CLI → App 和 App → CLI 的顺序部署：CLI 从 `.tgz` 安装到独立全局前缀，App 使用未注册到系统的 Release 程序及资源。CI 的 `verify:bundle` 则实际使用 NSIS 或 DMG。两种顺序都先启动正式桌面程序检查工作台会话，再用独立的原生驱动和已安装的运行资源核对交互，不向正式程序注入测试接口。

已有日常安装时，仅隔离主目录不能避免单实例转发。Windows 本地演练可在装配资源后从 `apps\desktop` 使用 `node ..\..\node_modules\@tauri-apps\cli\tauri.js build --ci --no-bundle --no-sign --config '{"identifier":"com.rockfox.camp.testlocal"}' -- --locked`，用本轮独立的测试标识替换示例值，再回到仓库根目录运行 `npm run verify:coexistence`。这只验证未注册目录，不得将测试标识用于正式封装或升级验收。演练后不带该覆盖项重新构建。

应用进程的测试 PATH 不包含外部 Node 或 npm。安装包演练为 CLI、App 和 Server 注入相同的临时用户，不设置 `ROCKFOX_CAMP_HOME`，核实三个入口解析到同一默认目录。单独的开发驱动显式指定隔离状态，以 `--menu-only` 启动，验证窗口初始隐藏、打开设置和返回恢复页。设置页两个开关用替代系统接口验证，不修改测试者的真实登录项。混装演练卸载 CLI 后重开桌面应用，或卸载 App 后用已安装 CLI 查询客户端目录，分别核对本机密钥未改变。

[原生登录启动验收](../test/startup.test.mjs)默认跳过。只在用户明确授权、具备交互式登录上下文时，为单次 `node --test test/startup.test.mjs` 设置 `CAMP_TEST_LOGIN_TASK=1`。Windows 注册带随机后缀的任务，核对禁用、启用和手动运行。macOS 只在临时目录生成 plist，换成随机测试标签后通过 `launchctl bootstrap` 加载到当前用户的图形会话，核对 `RunAtLoad`、固定启动器、状态目录和正常退出。两端均使用离线测试程序，结束后移除并核对，不改正式登录项、不停止本机服务、不注销会话。加载测试不替代一次真实登录。

首个入口提供 Server 代码，测试注入临时数据目录、模拟供应商、安装器和终端。已安装的 CLI 预览并执行 Codex CLI 接入，原生菜单和工作台按任务 ID 查看 50% 进度，独立 Chromium 从 CLI 给出的地址进入同一任务。浏览器显示完成，退出桌面应用后再从 CLI 执行 `jobs watch`；核对服务实例、任务 ID、下载和会话次数。真实上游、客户端安装和签名验证不在此演练内。

跨版本混装用 `npm run verify:coexistence -- --upgrade-from OLD_ARCHIVE`。目标 App 和 CLI 必须从同一份带完整提交标识的归档构建，旧归档须带[独立构建记录](#跨版本升级演练)。原生驱动先选择「暂不升级，打开工作台」，核对没有切换实例，再演练升级和回退。Windows PowerShell 使用 `npm.cmd run verify:coexistence '--' '--upgrade-from' $OLD_ARCHIVE`。四个桌面 CI 作业改用 `verify:bundle`，从实际安装资源执行同一演练。

旧 CLI 启动托管服务，App 内置 Node 核对实例并生成升级计划，原生窗口在升级前后分别打开工作台；旧 CLI 和 App 必须给出相同的回退计划。切换与回退使用各自安装包的正式模块，测试仅替换服务拉起方式以注入模拟供应商。移除旧 CLI 和 App 后，新 CLI 仍须查到原端口上的回退实例并能读取目录。这验证共享 Server 的升级与回退，不代表完成 App 安装器覆盖升级、签名或用户授权。

查看原生作业时分别核对窗口取样与安装结果。只有 `App upgrade, CLI rollback and service survival` 以及两种安装顺序的 `installed candidate verified` 均出现，且整个作业成功，才记录该目标的实装升级通过；不以构建成功或仅有预热数据替代。[Windows ARM64 示例](https://github.com/Yanhu007/rockfox-camp/actions/runs/50881970612/job/157055887725)。

## 持续集成

手动网关工作流的 `payload` 只生成一次当前 CLI 归档和构建记录，供所选系统下载，保留一天。`gateway` 在 Windows 和 macOS 的临时全局前缀中验证当前归档及[跨版本升级](#跨版本升级演练)，浏览器检查也读取实际安装目录。工作流只申请 `contents: read`，检出不保留 Git 凭据。

App 标签工作流由 `prepare` 独立生成共用归档，四个原生目标用 `npm run stage:desktop:from-cli` 核对并解包，不复用手动验证的产物。两条工作流均在单独目录检出并核对固定的 `CAMP_UPGRADE_BASE`，该归档只作为升级测试输入。

`npm run bundle:desktop` 使用锁定的开发依赖 Tauri CLI 从已装配的资源构建**未签名的测试候选**，输出到 `dist/`，不是可分发版本。开发机可在 `npm run build:desktop` 后执行该命令，再运行 `node test/verify-desktop-package.mjs --unpacked` 检查解包前的 Release 程序，不注册安装。macOS 封装 DMG 前，使用 Python 3.11 或更新版本创建封装环境：

```sh
python3 -m venv node_modules/.cache/camp-dmg
node_modules/.cache/camp-dmg/bin/python3 -m pip install --only-binary=:all: --require-hashes -r scripts/macos-dmg-requirements.txt
```

`npm run verify:bundle` 仅用于一次性 GitHub 托管运行器：Windows 安装当前用户 NSIS 后卸载；macOS 挂载 DMG，核对左侧应用、右侧 `Applications` 链接及箭头背景，再复制 `.app` 到临时目录。两者核对实际目标、内置 Node 和公共载荷，用模拟 Server 观察到已安装应用成功读取受会话保护的工作台状态。通过内置 Node 执行 `doctor`，Windows 要求 MSAL 原生 Broker 报告可用，macOS 不加载 Broker；不读取账户或登录。未签名安装包不上传；签名、公证、许可和完整升级验收单独跟踪。

| 时机 | 检查内容 | 通过条件 |
|---|---|---|
| PR 或合入 `main` | 按[测试规范](engineering-handbook.md#测试规范)本地验证，需要跨平台网关验证时手动运行 `Gateway Checks` | 不因推送或合并自动占用运行器 |
| 正式标签 | 核对受保护 `main` 最新提交和版本，执行打包、原生测试、窗口验收、签名与实装回退检查 | 授权维护者发起发布，四目标有效才自动交付；不再等待草稿审批 |

为减少 macOS ARM64 运行器占用，手动网关验证不再单独验证 Node 22.12.0。[最低运行版本](../package.json)仍为 22.12.0，不能把 Node 24 的结果当作最低版本的兼容性证据。测试只使用模拟账户、模拟上游和临时目录，不读取真实凭据、不调用 `login-*`、不连接真实计费服务、不写桌面配置。

在仓库根目录执行，每步失败立即停止并保留脱敏原因：

```sh
npm ci
npm test
npm run build
npm pack --dry-run
npx --no-install playwright install --only-shell chromium webkit
npm run test:browser
```

`npm run test:browser` 默认依次跑 Chromium 和 WebKit 的桌面、窄屏、模拟 Windows 和 GitHub CLI 修复场景。开发时可缩小范围，不改变 CI 或默认命令：

```sh
npm run test:browser:quick
npm run test:browser -- --scope settings
npm run test:browser -- "$PKG" --scope windows --engine webkit
```

`quick` 只检查两种宽度的七页加载、标题、横向溢出和脚本错误，不走长交互。`--scope` 也可选 `overview`、`clients`、`usage`、`diagnostics`、`settings`、`models`、`connections`（含 GitHub CLI 修复）或独立的 `windows` 场景。`--engine` 只选 `chromium` 或 `webkit`，省略时跑两者。可选的安装目录和原命令一致，输出标明范围与各引擎耗时。

`npm ci` 按锁文件安装，不能用 `--ignore-scripts` 的结果宣称原生 Broker 可用。`prepack` 会调用构建，但不会运行测试。[构建脚本](../build.mjs)检查根目录 `.mjs`、`admin/app.js`、列出的 `admin/modules/*.js` 的语法及必需资源，不生成 `dist/`，不验证浏览器能否加载模块。需要机器读取归档清单时用 `npm pack --dry-run --json --foreground-scripts=false`，避免构建输出混入 JSON。

POSIX 权限位断言不在 Windows 上执行；Windows 的文件权限必须另行检查实际 ACL。模拟 Broker 测试通过不代表真实 Windows 登录成功。

### 可选：真实客户端制品

经授权后在源码根目录执行 `node test/verify-client-artifacts.mjs --confirm-download`，可在末尾指定单个客户端 ID。全量下载可能超过 1 GB，不在普通测试和 CI 中运行。复用正式下载、摘要和适用的签名校验，按客户端独立清理临时目录；不启动客户端、不写入真实应用目录。

Windows x64 / ARM64 只验证桌面安装器，不执行它；手动渠道明确列为未验证。macOS ARM64 的应用包在临时目录解包、验签和复检。两端均将 Codex CLI 和 `agy` 放入各自的临时用户目录，再用各自的正式查找逻辑核对文件。Codex 还须从实际入口解析 `codex-package.json`，核对版本、执行服务、资源和搜索工具；单独运行 `codex --version` 不能证明后台服务可启动。制品证据与[六客户端实机验收](product-checklist.md#六客户端实机验收)分开记录，不能推断真实启动或原生调用。

更新 Windows Claude Desktop 时，分别核对[官网下载页](https://claude.com/download)的 x64 和 ARM64 `setup` 入口，固定同一份 `ClaudeSetup-*.exe` 的最终地址和 SHA-256。`exe` 入口的 `Claude-*.exe` 是独立的旧版安装包，即使版本和发布者相同也不能混用。运行 `node test/verify-client-artifacts.mjs --confirm-download claude` 从实际计划下载并验签，不能用预先下载的字节替代地址核验。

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

App 工作流向 [GitHub Releases](https://github.com/Yanhu007/rockfox-camp/releases) 交付四个签名安装包及校验和、清单与来源证明，不发布 CLI 归档。只有独立的 npm 工作流才发布经过验证的 `rockfox-camp-cli` 归档，不发布私有根包。按[中断和撤回流程](release-and-updates.md#发布续跑与撤回)处理部分成功，修复使用新版本号，不覆盖原包或移动既有标签。
