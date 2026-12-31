# Rockfox Camp 发布与自动更新设计

> [App v0.1.5](https://github.com/Yanhu007/rockfox-camp/releases/tag/v0.1.5) 于 2026-12-26 完成[四目标签名实装与发布](https://github.com/Yanhu007/rockfox-camp/actions/runs/51933326292)。CDN 保留 `0.1.5` 和 `0.1.4`。从 `v0.1.3` 或更早版本跨越[目录切换](camp-naming.md#旧服务交接)时，新目录不自动导入旧状态。签名覆盖安装验收另见 [Checklist](product-checklist.md#生命周期与更新共同通过标准)。

**Camp 只对外发布 Production 正式版。** 不发布 Dev 或 RC，不设独立预览版、安装目录或渠道切换开关。桌面应用沿用 `com.rockfox.camp`，CLI 沿用 `rockfox-camp-cli` 和命令 `rockfox-camp`。

**App 和 CLI 分开发版。** 普通分支推送、合入 `main` 和 PR 都不自动运行 Actions。先合入版本提交，再推送指向受保护 `main` 最新提交的 `vX.Y.Z` 注释标签。Windows 签名准备好后，只在 Infisical 授权一次。签名和安装验收通过后，Actions 公开 GitHub 正式 Release，再更新 Cloudflare R2/CDN。交付已验收的原件，不重编、不重签。

App 构建仍用 npm 安装依赖、打包和验证共享代码。四个桌面目标使用同一份内部归档，不依赖 `rockfox-camp-cli` 在 npm 上存在、同版或可发布。[CLI 独立发布](#cli-独立发布)目前暂缓；两者共用源码版本，不要求发布节奏一致。单独安装 CLI 不切换服务；App 的「重启并更新」会[一起更新托管服务](#用户如何更新)。

## Windows 云签名：一次授权，零本机签名环境

`v0.1.0` 使用了本机签名助手。`release patch` 增加修订号，已创建的正式标签即使未发布也不可复用。保留原 Certum 证书和四个原生目标。标签推送完成后，发起电脑可以关机。持证人在手机或其他电脑上登录 Infisical，为本次签名授权一次，不安装 SimplySign Desktop、Windows SDK、Rust 或本地签名助手，不下载或回传制品。

```mermaid
flowchart TD
    T[受保护 main 最新提交 → 正式标签] --> W[Windows x64 和 ARM64 原生构建及来源证明]
    T --> M[macOS 两架构签名、公证及实装]
    W --> B[独立的 Windows 签名作业核实两份输入]
    M --> B
    B --> A[通知持证人 → 在受保护的入口授权这一批]
    A --> S[两份主程序 → 各自卸载器 → 各自安装器]
    S --> V[两台原生 Windows 运行器分别验签、实装、升级和卸载]
    V --> R[签署更新、生成证明 → 不可变 GitHub Release]
    R --> C[逐件回读 CDN → 最后切换 latest.json]
```

1. **只授权已核验的批次。** 独立作业使用固定版本的签名与封装工具。核验两个 `request.json` 的 GitHub 来源证明、仓库、受保护标签、完整提交、运行 ID、平台、原生架构及全部输入字节。输入下载到临时目录，不假设 `dist` 已存在。请求授权前在工作区独占创建 `dist/signed`，拒绝混入旧制品。授权绑定本次尝试和两份输入的摘要。不同尝试可以复用同一运行内已验收的输入，不可复用旧授权。
2. **准备好再通知。** 两个 Windows 输入、两个 Mac 作业和封装工具都就绪才通知。持证人能查看产品、版本、来源提交、运行链接和签名范围。只在可信的授权入口确认；不在聊天、GitHub 参数、评论、日志、工作流制品或仓库中传递验证码、种子或个人会话。GitHub [环境审批](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/review-deployments)只能放行作业，不能代替证书服务授权。OIDC 证明运行身份，不代表持证人同意。
3. **一次授权覆盖六个文件。** 两架构的主程序先签后封装；每个 NSIS 卸载器在生成时签名并验签，最终再签安装器。授权仅限本批这六项、短时有效，不能成为任意文件或摘要的签名服务。固定证书 SHA-256、RFC 3161 时间戳、签后不可修补二进制、保留第三方原签名。任一步失败都不提交部分结果。
4. **权限和恢复。** Windows 签名作业没有 GitHub Release 写权限，脚本不读取 CDN 凭据。各作业共用[同一 Infisical 身份](#infisical-与-r2)，按需读取不是作业间的权限隔离。只有两份签名安装器都验收通过后才进入汇总和发布。拒绝、过期、来源或身份不符、签名不全时明确停止，绝不自动降级到本机签名或只签外壳。恢复时保留原标签，先核对原运行和制品摘要。签名已完成时只重试失败的后续阶段。

**签名实现。** [ssign](https://le-syl21.github.io/ssign/faq.html) 是第三方工具。原 [v0.1.8](https://docs.rs/crate/ssign/0.1.8/source/src/main.rs) 在使用缓存前先检查认证参数，不能按原方式反复调用 CLI。[批签进程](../scripts/production/windows-signer/src/main.rs)使用锁定的 `ssign-core`，只在内存中建立一次 SimplySign 授权，不加载或保存登录缓存。上线前须核对入口、权限、来源和拒绝路径；真实证书、托管运行器和线上交付的验收见 [M4](product-checklist.md#m4--制品与发布演练)，不能以模拟签名代替。

## 发布操作

可在支持仓库提示词的编辑器中使用 [`/release patch`](../.github/prompts/release.prompt.md) 引导 App 补丁发布。只核对配置用 `/release check` 或 `npm run release:check`。预检检查工作区、远端保护、App 环境和公开变量，不查询 npm 包及发布凭据，不创建标签、不签名或发布。配置齐全不等于真实签名或分发已经成功。

版本变更经过评审并合入 `main` 后，在干净检出中执行下列命令（macOS 使用 `npm`）。示例版本需替换为根包的实际版本。**这是正式发布命令，不是演练**：它会创建并推送带注释的标签，授权自动发布该提交。

```powershell
npm.cmd run release:production -- v0.2.0
```

1. [发版命令](../scripts/production/local.mjs)核对工作区与受保护 `main`，只推送一个标签，输出 Actions 链接后退出。后续不依赖原终端。
2. 看到 **Windows signing → Authorize in Infisical** 就绪通知后，在 Infisical 打开 **rockfox-camp-windows-approval → prod**。核对 `CAMP_SIGN_…` 名称、备注中的版本、提交和运行链接，只编辑对应行。将 `PENDING` 替换为手机上刚刷新的六位 SimplySign 码并保存一次。拒绝则改成 `DENY`。勿在聊天、GitHub、终端输入，不要上传二维码、种子或长期凭据。
3. 签名作业只接受本次尝试中新建的记录及首次修改。读到有效授权后先删除该项，再启动一次登录。成功后自动封装、验签、实装并发布。`github-release` 和 `cdn` 均成功且实际下载匹配才算交付，不能据此推断 CLI 已发布。

授权等待最多 40 分钟。超过窗口、重复修改、错码或授权失效时停止，不重放验证码。不同尝试使用不同入口；不要编辑旧条目。删除不等于擦除 [Infisical 历史版本](https://infisical.com/docs/documentation/platform/secret-versioning)。签名作业会短暂接触本次验证码，GitHub Secrets、参数、输出、日志和制品不存储其值。

### 新电脑恢复发布环境

**只做签名授权时不需要恢复任何工具。** 如需从新 Windows 电脑发起版本发布，打开支持 [WinGet](https://learn.microsoft.com/windows/package-manager/winget/) 的 Windows PowerShell，整段粘贴执行。只在系统要求时确认安装，按提示用仓库所有者账号登录 GitHub。恢复不要求登录 Infisical 或输入 SimplySign 验证码。

```powershell
& {
    $ErrorActionPreference = 'Stop'
    $path = Join-Path $env:TEMP ("camp-restore-" + [guid]::NewGuid() + ".ps1")
    try {
        Invoke-WebRequest -UseBasicParsing -Uri 'https://raw.githubusercontent.com/Yanhu007/rockfox-camp/main/scripts/production/restore-windows.ps1' -OutFile $path
        if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne '5937c02e63b8589a5fce5f27e58a1604288001fe472715aacd557377a73c0dfe') {
            throw 'Unexpected recovery script. Check the current release handbook on main.'
        }
        & $path
    } finally {
        if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path }
    }
}
```

[入口脚本](../scripts/production/restore-windows.ps1)补齐 Git、GitHub CLI、Node.js，克隆到 `$HOME\rockfox-camp-release`。重跑只接受同一 HTTPS 仓库、干净的 `main` 和快进更新。已有专用检出和 npm 时，也可在该目录执行 `npm.cmd run release:restore`。下载校验失败时重新查看 `main` 的本页；系统策略阻止脚本或安装时按组织政策处理，不关闭安全检查。维护脚本时同步更新上方 Git 原始文件的 SHA-256。

恢复只检查公开配置，不读取、生成或写入任何签名凭据。前提是云端项目、授权及手机签名能力仍可用；云端密钥被删除后，脚本不能重建原密钥。

| 结果 | 含义与处理 |
|---|---|
| `发布工具已恢复`，退出码 `0` | 本机与发布配置预检通过；真实签名、实装和交付仍须独立验收。 |
| 已恢复，退出码 `2` | 本机可用，App 正式发布仍被列出的条件阻止，例如发布尚未启用。不要重新生成密钥。 |
| 恢复失败 | 根据提示核对账号、安装权限、检出目录、云端映射和指纹后重跑。不会替换旧密钥或修改发布渠道。 |

恢复和正式发布是两条不同命令。恢复不写 GitHub 或 Infisical、不改变发布开关、不创建标签。之后用 `npm.cmd run release:check` 复查，只有明确要发版时才执行正式发布命令。

### 一次性配置

在仓库 **Settings → Rules** 保护 `main`，对 `v*` 限制创建者并禁止修改和删除；开启 [不可变 Release](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases)。在 **Settings → Environments** 为 `production`、`production-windows`、`production-macos`、`production-tauri` 和 `production-cdn` 分别配置仅允许 `v*.*.*` 标签部署，作业再严格校验正式版本。不增加重复的人工批准步骤，现有组织审批策略仍须遵守。

| 位置 | 所需配置 |
|---|---|
| Windows 签名作业 | `windows-latest` 托管机使用 PowerShell、Git for Windows、`gh attestation verify`、Windows SDK SignTool 和锁定的 Rust/Cargo、Tauri、`ssign-core`。不安装桌面签名客户端。 |
| Actions 仓库变量 | `CAMP_WINDOWS_CERT_SHA256` 为预期签名证书的 64 位十六进制 SHA-256 指纹；`TAURI_SIGNING_PUBLIC_KEY` 为 Tauri 公钥文件内容。CDN 桶、域名和目录由[发布代码](../scripts/production/identity.mjs)固定，不需要再填。 |
| Camp 更新签名 | 首次授权时用 Tauri 生成带随机密码的密钥对，核对签名后只将公钥、加密私钥、密码写入 Camp 专属 Infisical 项目。GitHub 只登记公钥和 ID，不保存私钥或密码。已有密钥时禁止自动覆盖。 |
| Infisical | 仓库变量 `INFISICAL_PRODUCTION_IDENTITY_ID` 填 `rockfox-production` 的 Machine ID，另填[五个项目 ID](#infisical-与-r2)。`INFISICAL_REGION` 默认 `us`，欧洲区填 `eu`。 |

完成[首发放行条件](#首发放行条件)并确认以上权限后，最后将仓库变量 `CAMP_RELEASE_ENABLED` 设为 `true`。此开关只控制新的 App 发布，不触发 npm，也不撤回已有发布。

### 基础统计放行

`CAMP_TELEMETRY_ENABLED` 与发布开关独立，默认不设置。不因发版自动开启遥测。完成[基础统计放行条件](telemetry.md#隔离运行与上线边界)并单独获准后，只有 App 正式标签工作流的 `prepare` 可以将 `true` 传给[公共包构建](../scripts/pack-cli.mjs)。脚本核对受保护标签、仓库与发布者后，只在暂存副本中开启采集模块的构建标记，再计算公共载荷摘要。仅修改包清单不能开启遥测。普通候选包保持关闭，开发与验证不向生产发送。移除变量仅影响之后构建的包；已发布版本紧急停收须在接收端按产品暂停。

混装时，桌面壳和 CLI 分别以自身公共载荷的标记决定是否发出活动信号，不能借用另一个已放行版本的 Server 获得资格。桌面调试驱动不发送活动，也不回退成浏览器入口。独立浏览器仍按提供工作台的 Server 判断。

### CLI 独立发布

**当前暂停。** [Camp CLI · npm](../.github/workflows/release-npm.yml) 没有标签或分支推送触发器，不使用 App 的标签、签名环境、安装包、GitHub Release 或 CDN。恢复 CLI 发布时另行确认包名、所有权和 npm 当时的发布政策。

1. 单独配置 `production-npm` 环境，只允许受保护的 `main`。已登记包使用 [Trusted Publisher](https://docs.npmjs.com/trusted-publishers/)：`Yanhu007/rockfox-camp`、`release-npm.yml`、环境 `production-npm`，允许 `npm publish`。不要将 npm 权限授予 App 工作流。
2. 如果仍需首次登记且 npm 允许该方式，只为该版本设置 `CAMP_FIRST_VERSION` 和 `production-npm` 的 `CAMP_FIRST_PUBLISH_TOKEN`。不满足政策时停止，由包所有者处理首发，不发布占位版本。首发完成立即撤销并删除临时凭据与首发变量。
3. 独立开启 `CAMP_NPM_RELEASE_ENABLED=true` 后，只有仓库所有者可从 `main` 手动运行，输入与当前源码一致的 `X.Y.Z`。核对受保护 `main` 最新提交，单独生成和实装 CLI 包；只向发布作业交接该归档和收据。[发布器](../scripts/production/registry.mjs)复核提交、包名、版本、摘要以及发布后的 npm `latest` 和 SHA-512 完整性。已发布且一致时不重发，冲突时停止。

### Infisical 与 R2

**Rockfox 组织下，Camp 发布只用一个机器身份 `rockfox-production`，保留五个独立项目。** macOS、Windows、Tauri 和 CDN 作业都用 `INFISICAL_PRODUCTION_IDENTITY_ID`，各自通过 GitHub OIDC 取得短期令牌，不跨作业传递令牌。项目不合并，凭据不复制。npm 仍独立发布，不使用这个身份。

**权限边界：** 下表只列 Camp 发布所需的项目，不是共用身份的完整授权清单。OIDC 限定哪些作业能登录，登录后所有使用方都拥有该身份的全部项目权限。例如 CDN 脚本只读 R2 字段，但该身份也能读签名项目。项目 ID、路径和按名读取只限制正常脚本行为。新增使用方前须明确审核其对全部项目的访问；维护 Camp 的绑定时保留其他已授权使用方的规则。

| Rockfox 项目与 `prod` 路径 | 项目 ID 变量 | `rockfox-production` 项目角色 | 正常读取的 GitHub 环境 |
|---|---|---|---|
| `rockfox-production-macos` · `/macos-signing` | `INFISICAL_MACOS_PROJECT_ID` | Viewer | `production-macos` |
| `rockfox-production-cdn` · `/` | `INFISICAL_CDN_PROJECT_ID` | Viewer | `production-cdn` |
| `rockfox-production-windows` · `/` | `INFISICAL_WINDOWS_PROJECT_ID` | Viewer | `production-windows` |
| `rockfox-camp-windows-approval` · `/` | `INFISICAL_WINDOWS_APPROVAL_PROJECT_ID` | Member | `production-windows` |
| `rockfox-camp` · `/tauri-signing` | `INFISICAL_TAURI_PROJECT_ID` | Viewer | `production-tauri` |

Windows 项目仅存 `CERTUM_EMAIL`、`CERTUM_CERT_SHA256`，后者对应 GitHub 的 `CAMP_WINDOWS_CERT_SHA256`。不保存动态验证码或种子。Camp 项目仅存 `TAURI_SIGNING_PUBLIC_KEY`、`TAURI_SIGNING_PRIVATE_KEY` 和 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`；`assemble` 在核对制品和依赖清单后读取三项，公钥与 GitHub 不符即停止。只有签名子进程获得私钥及密码，签名后用公钥复验。

1. 在 Infisical **Access Control → Machine Identities** 保留 `rockfox-production`，开启删除保护，组织角色 `No Access`。在各项目选择 **Assign Existing**，按表授予[项目角色](https://infisical.com/docs/documentation/platform/access-controls/role-based-access-controls)。内置角色覆盖项目内所有环境，不按路径授权。唯一可写项目只放 Windows 临时授权条目，不放长期配置。原 `rockfox` 项目不授权，也不是回退源。
2. 只启用 [GitHub OIDC](https://infisical.com/docs/documentation/platform/identities/oidc-auth/github)。Issuer 和 Discovery URL 均为 `https://token.actions.githubusercontent.com`，Audience 为 `https://github.com/Yanhu007`。共用身份中 **Camp 对应的条目**按本仓库[不可变 Subject](https://docs.github.com/en/actions/reference/security/oidc#immutable-subject-claims) 的 `sub_claim_prefix` 拼接 `:environment:production-{windows,macos,tauri,cdn}`，用[明确枚举](https://infisical.com/docs/documentation/platform/identities/oidc-auth/general)而不是环境通配符。Camp 仅允许 `workflow_ref` 为 `Yanhu007/rockfox-camp/.github/workflows/release.yml@refs/tags/v*.*.*` 的标签推送，`event_name=push`、`actor_id` 为仓库所有者 ID、`runner_environment=github-hosted`。不得给 Camp 的分支或 PR 授权。访问令牌有效期和最长有效期均为 5 分钟，每枚最多 90 次请求，以覆盖 Windows 等待期间每 4 秒轮询、每 3 分钟重新登录。
3. 本机预检和 `prepare` 检查一个机器身份与五个不同项目的 ID，不回退到旧分项身份变量。它们不能证明云端授权。各作业仅传入共用身份 ID 和所需项目 ID。[读取器](../scripts/production/infisical.mjs)逐项按名读取并校验返回的项目、环境与路径，不展开引用或导入其他目录。macOS 读取 `CSC_LINK`（Base64 编码的 P12，不能是 URL）、`CSC_KEY_PASSWORD`、`APPLE_ID`、`APPLE_TEAM_ID`、`APPLE_APP_SPECIFIC_PASSWORD`。仅签名子进程接收完整五项，验收进程仅接收 Team ID。CDN 在不可变 GitHub Release 及其附件核对通过后才读取下表五项，不读取 `CLOUDFLARE_R2_API_TOKEN`。Windows 本机发布不需要登录 Infisical。
4. R2 凭据须能读取、写入和删除 `rockfoxai-cdn` 中的 Camp 对象，不授予账户管理权限。**共享桶的目录不是权限边界。** 脚本只写本次版本文件和更新指针，只删除[核准的旧版清单](#r2-版本目录与清理)中的对象，不列桶。若要求存储端也强制限制前缀，需另外部署[按前缀授权的临时凭据](https://developers.cloudflare.com/r2/api/s3/temporary-credentials/#paths)等控制。

| Infisical 名称 | 用途 |
|---|---|
| `CLOUDFLARE_R2_ACCESS_KEY_ID`、`CLOUDFLARE_R2_SECRET_ACCESS_KEY` | 仅在 AWS CLI 子进程环境中映射为 `AWS_ACCESS_KEY_ID`、`AWS_SECRET_ACCESS_KEY`。 |
| `CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_R2_DEFAULT_ENDPOINT` | 账号须为 32 位十六进制；S3 端点必须匹配 `https://<账号>.r2.cloudflarestorage.com`，不能填公开 CDN 域名。 |
| `CLOUDFLARE_R2_REGION` | 固定为 `auto`，映射至 `AWS_DEFAULT_REGION`。 |

认证或校验失败即停止，不回退到 Azure、本机配置或已注入的 AWS 密钥。凭据不写入 `.env`、`GITHUB_ENV` 或发布制品。用 `node scripts/production/cdn.mjs --dry-run` 可离线列出桶名与计划 URL；不登录、不上传，也不证明云端权限已就绪。

## 与手动 Gateway 验证的区别

[基线 `1a2e2ec` 的九项 CI](https://github.com/Yanhu007/rockfox-camp/actions/runs/50938679169) 已覆盖公共归档、四个原生安装目标和四组网关检查。[打包脚本](../scripts/bundle-desktop.mjs)默认使用 `--no-sign`。[本机服务切换](../apps/desktop/src/preferences.rs)调用 `service update`，不联网获取版本；[桌面应用更新](../apps/desktop/src/updates/mod.rs)仅在桌面壳中运行，不依赖网关工作流或 npm 发行版。

[首次 App 发布](https://github.com/Yanhu007/rockfox-camp/actions/runs/51351066192)使用原标签 `v0.1.0` 和提交 `e81224e`。Windows 交接超时后仅重开交接作业，用本机助手 `3af1395` 在原标签的干净检出中完成签名，未重编四个目标、未发布 npm 包。

`v0.1.1` 因封装失败未发布，保留原标签。修复合入 `main` 后，推送指向 `5ca10cf` 的 `v0.1.2` 注释标签触发[正式发布](https://github.com/Yanhu007/rockfox-camp/actions/runs/51558346419)。Apple Silicon 作业两次因容量不足未取得运行器，仅在原运行重排该作业，第三次取得运行器后复用另外三个目标的产物。`v0.1.2` 的上一成功版是 `v0.1.0`，不是 `v0.1.1`。

| 参考桌面发布流程 | Camp 的取舍 |
|---|---|
| `npm version --no-git-tag-version` 准备版本，再由维护者推送 `v*` | 保留两个动作；标签、版本与受保护 `main` 最新提交不一致时，在取得签名权限前停止。 |
| GitHub 交接制品，Windows 由持证人签名，macOS 在 CI 公证 | 沿用签名身份和授权方式。未签名输入不进公开 Release，签后必须重新实装。 |
| 四份 ZIP、独立更新器、多份渠道清单 | 改用 [Tauri 2 Updater](https://v2.tauri.app/plugin/updater/) 和一个正式更新地址。Windows 复用 NSIS，macOS 归档已公证的 `.app`。 |
| 重新下载、签名、覆盖目录 | 版本文件只写一次，校验成功后才更新 `latest.json`，保留历史文件和上一版恢复入口。 |

## 版本与标签

[根 `package.json`](../package.json) 的 `version` 是唯一版本源，根包继续 `private: true`。[Tauri](../apps/desktop/tauri.conf.json) 继续直接引用它。升版时按发布提示词同步 `package-lock.json` 顶层和 `packages[""]`、桌面 `Cargo.toml` 和 `Cargo.lock` 中的本产品版本；生成变更、兼容性、重启影响和回退说明。准备版本不等同于授权发布。

只接受三段数字的正式版本，例如 `0.2.0` 对应 `v0.2.0`。拒绝预发布后缀、构建元数据、数字前导零和浮动标签。[制品命名函数](../scripts/release.mjs)能处理更宽的 SemVer 范围，不能代替正式发布检查。

1. 助手只在远端 `main` 当前提交创建标签。已有标签必须解析到当前检出的同一提交，不移动、不重复推送。单独推送标签不会启动本机助手。
2. `release.yml` 只监听 `vX.Y.Z` 形状的标签推送。仅所有者新建受保护标签且开启发布时，`prepare` 才检出 `main`，核对检出 `HEAD`、事件 `GITHUB_SHA`、[受保护分支的最新提交](../scripts/production/identity.mjs)、带注释标签指向、版本和锁文件。旧提交即使已合入也不能用于新发布。GitHub 的标签过滤器不能判断分支归属；错误标签可能出现一条运行记录，但不能进入打包和签名。先在分支打标签再合入不会补触发。
3. 正式发布串行执行，不取消在途发布。续跑时核对原批次、制品摘要和线上状态，拒绝旧任务覆盖较新版本。

## CI 与签名交接

| 阶段 | 输入、行为与放行条件 |
|---|---|
| 手动网关检查 | [Gateway Checks](../.github/workflows/ci.yml) 仅接受手动触发，可选单个系统或全部系统。只读，不申请签名或发布权限，不构建桌面安装包，不是发版前置。 |
| 标签构建 | `prepare` 运行发布回归，并通过 `pack:cli` 生成一次当前 `.tgz` 与 `.camp.json`。四个原生目标均核对 CPU 架构，执行 `stage:desktop:from-cli`、Rust 测试和桌面窗口验收；Windows 另测 PowerShell 与 ACL。随后正式封装并验证签名安装包，不再另外申请一批机器制作未签名候选。历史升级基线在独立目录，仅作输入。 |
| 原生装配 | 拆开 [Tauri 编译与封装](https://v2.tauri.app/distribute/#bundling)。无密钥作业生成目标程序、运行资源、逐文件摘要和来源证明；受保护步骤只接收已核验的本批输入。正式路径缺签名或公证即失败，不能回退到日常 `--no-sign`。 |
| 签前/签后验收 | Windows 双架构在无密钥构建阶段打包未签名 NSIS 安装器，用 `verify:cli`、`verify:bundle -- --upgrade-from …` 完成主程序、内置 Node、原生库、Broker 装载、Portal、双顺序混装、共享服务升级与回滚验收，并产出原生依赖清单随来源证明交给 `sign-windows`；`sign-windows` 签署并逐件用 SignTool 验签应用、卸载器与安装器后，直接产出最终收据和清单进入汇总与发布。macOS 双架构在签名、公证与装订后于同机执行 `verify:bundle -- --signed --upgrade-from …`。这不替代单独的旧签名 App → 新签名 App 覆盖升级验收。 |
| 汇总 | [实装记录](../test/verify-desktop-package.mjs)和[依赖清单](../scripts/inventory.mjs)只取完整作业成功的结果。检查再分发许可、签名与时间戳、公证和装订结果、SHA-256、来源证明及恢复说明。 |

**复用同一套平台签名认证，单独限定 Camp 的使用权限。**

| 用途 | 签名与验收 |
|---|---|
| [macOS](https://v2.tauri.app/distribute/sign/macos/) | [签名脚本](../scripts/production/sign-macos.sh)将 Developer ID 证书导入临时钥匙串，先签内置 Node，再由 Tauri 签名、公证和装订 `.app`。[DMG 封装](../scripts/macos-dmg.py)直接写入「Rockfox Camp → Applications」布局，不依赖 Finder 会话。封装后单独签名、公证和装订 DMG，核对 Team、Gatekeeper 及公证票据。挂载最终 DMG，从同一 `.app` 制作更新归档并复验。 |
| [Windows](https://v2.tauri.app/distribute/sign/windows/#custom-sign-command) | 两架构共用一个受保护的 `sign-windows` 作业。`ssign-core` 只登录一次，先签两个主程序，再由 Tauri 依次封装当前用户 NSIS，逐个签卸载器及最终 EXE。保留第三方原始签名，使用 SHA-256 和 RFC 3161 时间戳。每个文件均以 `signtool` 核对信任链、预期发布者和时间戳。 |
| 更新包 | [汇总脚本](../scripts/production/package.mjs)用 Camp 的 Tauri 更新密钥签最终 EXE、`.app.tar.gz` 和更新指针，绑定文件名和版本，并用 Minisign 复验。平台签名不能替代更新签名。本机预检、标签门禁和汇总签名均须匹配[内置公钥](../apps/desktop/tauri.conf.json)；轮换须单独设计用旧钥签发过渡版的流程，不能只替换云端配置。 |

两个[签名请求](../scripts/production/windows.mjs)绑定仓库、标签、提交、运行 ID、架构及完整输入摘要。[协调器](../scripts/production/sign-windows.mjs)用 `gh attestation verify` 校验来源，将签名程序、证书指纹、两个请求摘要与运行、尝试编号绑定到唯一授权项。仅通过子进程标准输入交付本批登录资料，不传给 Tauri 或 NSIS。[封装回调](../scripts/production/sign-windows.ps1)只在当前运行器本机管道提交文件名，由协调器按顺序确定允许的文件。任一架构缺少卸载器验签即失败。

签名输入保留 7 天，不是发行包。两个 Windows 安装器都验签通过后才上传为内部制品，由 x64 和 ARM64 托管机分别实装。GitHub 草稿不再中转签名请求，只在所有目标验收与汇总成功后由 `github-release` 创建。

平台签名、更新签名和 CDN 共用 Infisical 机器身份；Windows 持证人授权、GitHub 发布权限和 npm 授权仍彼此独立。仓库间不继承 Secrets，签名机不运行 PR 作业。工具固定到经审查版本，Actions 固定完整提交，不向依赖安装或验收命令显式传入签名私钥，临时钥匙串和证书在退出时清理。只有写 Release 的作业获 `contents: write`，来源证明和 npm 发布按作业授予所需的 OIDC 权限。制品、日志和证明不含密钥或用户状态。

## 制品与更新清单

保留[五个主制品的命名](product-plan.md#发布命名)和[严格汇总](../scripts/release.mjs)。`V` 为不带 `v` 的完整版本。下表各行的更新签名均针对**最终下载字节**。

| 原生目标 | 手动安装 | Tauri 平台键 | 自动更新 |
|---|---|---|---|
| Windows x64 | `Rockfox-Camp-V-windows-x64.exe` | `windows-x86_64` | 同一 EXE |
| Windows ARM64 | `Rockfox-Camp-V-windows-arm64.exe` | `windows-aarch64` | 同一 EXE |
| macOS Intel | `Rockfox-Camp-V-macos-x64.dmg` | `darwin-x86_64` | `Rockfox-Camp-V-macos-x64.app.tar.gz` |
| macOS Apple Silicon | `Rockfox-Camp-V-macos-arm64.dmg` | `darwin-aarch64` | `Rockfox-Camp-V-macos-arm64.app.tar.gz` |

- **`release.json`**：内部 `release:manifest` 仍严格验证 `rockfox-camp-cli-V.tgz`、上表四个安装包及各自的 `.camp.json`。对外清单只列四个安装包的文件名、字节数和 SHA-256，保留版本、标签、提交、协议、状态格式、公共代码摘要 `payloadSha256` 和内部归档摘要 `payloadArchiveSha256`。安装器架构取实装程序与 Node，不取 NSIS 外壳。
- **`updater.json`**：从同批签名结果生成 [Tauri 静态清单](https://v2.tauri.app/plugin/updater/#static-json-file)。包含 `version`、`notes`、`pub_date` 和四个 `platforms`，每项含固定 HTTPS `url`、`.sig` 的文本内容 `signature`（不是路径）、`size` 和 `sha256`。两份 macOS 归档、四份签名、清单、依赖和证明均在主制品目录外单独核对，不能忽略未知附件。
- **正式版 `latest.json`**：不是直接传给 Tauri 的文件。签名覆盖 App 产品 ID、递增 `generation`、`paused`、版本、提交和两份清单摘要，不声明 npm `latest` 或 CLI 发布状态。App 用内置公钥验签后再解析，记住已接受的最高代次及摘要，拒绝旧代次或同代不同内容。不得由远端指定公钥、任意安装命令或其他产品的地址。

R2 桶 `rockfoxai-cdn` 对应公网域名 `https://cdn.rockfoxai.com`。对象键使用 `apps/camp/production/` 前缀，不带 `./` 或前导 `/`。以下版本号仅为示例：

```text
apps/camp/production/
├── latest.json                 唯一可变的签名更新指针
└── 0.2.0/
    ├── release.json            四个桌面安装包的发布清单
    ├── updater.json            四个桌面目标的更新清单
    └── Rockfox-Camp-0.2.0-*    安装包、更新归档和签名
```

客户端固定从 `https://cdn.rockfoxai.com/apps/camp/production/latest.json` 开始检查。Cloudflare 对该路径和错误响应不要设置长缓存；指针每次重新验证，版本文件只写一次并长期缓存。禁止整桶同步删除、重签已验收的制品或在更新入口失效时改用 GitHub Latest。

### R2 版本目录与清理

**直接上传带完整对象键的文件，不用控制台的 Add folder 预建目录。** [R2 的目录是前缀分组](https://developers.cloudflare.com/r2/objects/#prefixes-and-folders)。最后一个对象删除后，普通版本目录就会消失。手动建目录则会额外写入一个以 `/` 结尾的零字节对象，删光内容仍会显示。遇到这种情况，先按完整前缀列出原始对象，确认只剩自己创建的占位对象再清理。[控制台删除文件夹](https://developers.cloudflare.com/r2/objects/delete-objects/#delete-via-dashboard)会同时删除其下所有内容。

2026-12-22 在 `rockfoxai-cdn` 空的 `test/` 前缀实测：手建 `test/` 后直接上传三个版本的样本和一份模拟指针，公开域名四个地址均返回 200 且内容一致。删除最旧样本后，控制台和 R2 分组只剩两版，旧地址返回 404，另两版和指针仍返回 200。清空样本后仅剩 `test/` 零字节对象。通过控制台删除该文件夹并重新加载，R2 原始对象数、版本分组和界面对象行均为零，五个地址全部返回 404。样本使用 `no-store`；正式文件的[边缘缓存](https://developers.cloudflare.com/r2/reference/consistency/#caching)可能在源站删除后仍可访问，不能只凭公网状态判断源站已清理。

**自动保留最近两个成功版本。** [CDN 作业](../scripts/production/cdn.mjs)按序上传、逐件回读 12 个版本文件、条件切换并回读 `latest.json`，之后才进入[历史清理](../scripts/production/retention.mjs)。例如 `0.1.1` 只有标签、`0.1.0` 和 `0.1.2` 已成功时，`0.1.3` 交付后保留 `0.1.3` 与 `0.1.2`，仅核对并移除 `0.1.0` 的 12 件分发文件。首发或只有两版时不删除。

1. `cdn` 使用 `actions: read` 查询本仓库 `release.yml` 成功的标签推送，按运行代次排序并核对版本严格递增。非正式标签、失败批次、未确认的版本目录不作为删除依据。正常切换前的已签名指针须与上一成功批次一致。续跑时从成功记录恢复上一版，不把当前版算两次。
2. 确认上一版和候选批次的 `cdn` 作业成功，核对不可变 GitHub Release、标签、提交、批次、附件以及 `SHA256SUMS` 本身的摘要。使用本地发布规则生成精确文件名，回读 R2 原件逐项计算 SHA-256。上一版必须齐全。所有候选都核实完才能开始删除；无历史清单则不碰该前缀，清单之外的对象、占位符和其他产品均不操作。
3. 每次删除前复查当前指针的 ETag 和摘要，使用带 `If-Match` 的 `HeadObject` 核对目标 ETag，再对同一键发送带 `If-Match` 的 `DeleteObject`。只在 R2 直接读取返回 `NoSuchKey` 时记为已清理。最后移除各版 `release.json`，中断后可以复核余项。既不清空目录，也不动 GitHub Release、标签和 npm。边缘缓存和已下载副本可能仍可用。

发布与清理共用 `camp-production` 串行组。Cloudflare [兼容表](https://developers.cloudflare.com/r2/api/s3/api/#implemented-object-level-operations)列出条件读取，但未承诺跨键事务或 `DeleteObject` 的条件语义。不要同时手改生产对象。指针变动、核对失败或存储端拒绝条件操作时立即停止，不回退到无条件删除。若日志已有 `Verified 12 objects` 而清理中断，新版本可能已生效：先核对线上指针和 GitHub Latest，确认一致后只重试原 `cdn` 作业。已生效的同批次不会重写指针或安装包。

## 发布、续跑与撤回

1. **GitHub。** [发布作业](../scripts/production/github.mjs)核对标签、批次和全部附件：四个已签名安装器、`SHA256SUMS`、`release.json`、`dependencies.json`、`provenance.jsonl`。草稿齐套后自动公开为不可变正式版，确认是 Latest 且非预发布。草稿仅用于交接，不要求人手工点发布。
2. **CDN。** 重新检查标签、提交、批次、不可变 Latest 和八个附件的名称、大小及摘要。[R2 作业](../scripts/production/cdn.mjs)上传四个安装器、两个 macOS 更新归档、四份更新签名和两份清单，逐件从对外 HTTPS 地址下载并复算摘要。全部一致才[条件写入](https://developers.cloudflare.com/r2/api/s3/conditional-operations/)已签名的 `latest.json`，首次要求不存在，后续匹配旧 ETag；回读成功才算完成。
3. **中断续跑。** 保留原运行和标签。未授权或已超时的批次不能重复使用原验证码。在原 Actions 运行中仅重试失败作业，每次签名尝试重新建立授权项；不重跑已成功的签名作业。若部分上传或结果不明，先[核对草稿](ci-and-release.md#渠道中断后的离线核对)，不盲目覆盖。冻结的 `production` 制品保留 30 天。已存在的版本文件必须逐字节相同；原件丢失或摘要冲突时停止，用新版本修复。
4. **撤回推荐。** 先以更高 `generation` 暂停自动更新并回读，再把 GitHub 推荐版恢复到上一已验版本，给问题版本加说明。若没有可回退版本，保持暂停并公告。保留原标签和资产；已安装设备不自动降级，修复走更高版本。不改变 CLI 的 npm 分发状态。普通 CDN 作业发现已签名的暂停指针时，在写入任何版本文件、切换指针或清理历史前停止。重试原作业不能解除暂停；恢复推荐须另行授权，进度见[实施 Checklist](product-checklist.md#待办总表)。

## 用户如何更新

**升级至 `v0.1.5`。** 从 `v0.1.3` 或 `v0.1.4` 点「重启并更新」时，旧更新器只退出桌面端。新版在首次重开核实更新记录和本地文件后，补做托管服务交接。从 `v0.1.4` 升级沿用原状态；从更早版本升级请先私下备份，按[旧服务交接](camp-naming.md#旧服务交接)重新绑定账户和接入客户端。没有更新记录时，普通打开不自动切换。

**首次升级。** `v0.1.2` 及更早版本不会发现新版本。请先从 [GitHub Releases](https://github.com/Yanhu007/rockfox-camp/releases/latest) 手动安装一次对应系统和架构的 `v0.1.3` 或更高版本。`v0.1.3` 是首个能发起更新的正式版，不代表已完成升级至下一版的覆盖安装验收。

**日常使用。** 在桌面窗口左侧边栏点击「桌面应用 → 检查更新 / 桌面设置」，或 Windows 右键托盘图标、macOS 点击菜单栏图标，选「检查应用更新…」。应用启动后异步检查，运行期间每 6 小时加不到 15 分钟的随机延迟再检查。退出应用后不留更新进程。本机服务停止时仍能检查。

1. 默认自动下载。关掉「自动下载更新」后只提示可用版本，点「下载更新」才下载。进度与结果在设置页显示，系统菜单同步状态；允许系统通知时也提醒用户。「稍后提醒」对本批次推迟至少 6 小时，期间仍可主动操作。
2. 验签完成才显示「重启并更新」。从 `v0.1.5` 发起更新只需这一次确认：先核实托管服务，等旧进程退出、原端口释放再安装。重开后自动使用应用内置的新版服务。普通退出、自动检查、下载和推迟提醒均不停服，不重启外部客户端。
3. 重开后分别核对应用和服务结果。若服务忙，请等任务结束；终端前台的 `serve` 请在原终端停止。安装未完成可重新检查，或用「重新下载当前版本」打开相应的官方安装包。不自动重装或降级。

**更新信任边界。** [原生更新器](../apps/desktop/src/updates/mod.rs)只接受内置设置页的固定操作，不接受网页传入的 URL、路径、公钥或安装命令。浏览器 Portal 没有更新权限。

- [清单核对](../apps/desktop/src/updates/manifest.rs)：固定 HTTPS 源，不跟随重定向。先用 Minisign 验证指针，持久化最高代次及签名载荷摘要；只选更高的三段正式版。核实两份清单、提交、协议、状态格式、四个目标和签名中的文件名与版本。Tauri `restore_update` 直接解析已验清单，不另取远程元数据。
- [下载与安装](../apps/desktop/src/updates/platform.rs)：每次一个任务，单包上限 256 MiB，下载超时 180 秒。校验大小、SHA-256 和 Tauri 签名；Windows 用系统 PowerShell 对照当前程序与安装器的有效签名、签名证书和时间戳；macOS 只允许可写的应用目录，限制解包范围并核对 Apple 团队、标识和 Gatekeeper。Windows 换证后旧客户端须用官方安装包手动过渡。
- [本机状态](../apps/desktop/src/updates/storage.rs)：在应用自己的 `updates` 目录原子保存偏好、已验代次、缓存和待核对记录。用户确认绑定当前批次；安装前重新验签、核对缓存、本地载荷并再次获取指针。断网、暂停、撤回或内容变化时不安装。
- [服务交接](../apps/desktop/src/updates/service.rs)：独占内置运行时、退出菜单监视器，先持久化目标版本和服务绑定摘要，再按实例正常停服。重开时先核对版本、提交、公共载荷清单及逐文件摘要，再完成交接，之后才连接工作台、启动监视器和检查更新。安装器报错或重开仍是完整的原版时尝试恢复原服务。无法核验的载荷不参与交接，不把启动安装器当作更新成功。

**CLI。** 拟新增 `rockfox-camp update check --json` 和交互式 `rockfox-camp update`，自动化沿用 `--plan` / `--apply PLAN_ID --no-input --json`。独立核对 CLI 发布证明、npm `latest`、归档完整性和当前 npm 全局安装前缀，不使用 App 的 `latest.json`。只安装更高的正式版，并从原入口复核。其他安装方式提供对应指引，不提权、不改另一份 CLI。App 不代装全局 npm 包；`status`、`doctor`、帮助和脚本不附带联网检查。

**共享服务。** App / CLI 平时复用兼容实例。桌面设置分别显示桌面应用版本和 [`server.info`](../packages/server/control.mjs) 的实际运行版本。联合更新与手动「切换本机服务版本」复用 [`service update`](cli.md#切换已托管的服务版本) 的[版本切换逻辑](../packages/bootstrap/transition.mjs)，不增加第三个下载器，不改全局 CLI。

| 场景 | 必须发生的结果 |
|---|---|
| 已停或未配置 | 已停的托管副本通过启动器自检后切换，下次启动使用新版；不启动服务。未配置不代为安装服务。 |
| 旧目录、来源未知或代次不兼容 | 仅交接[已核实的旧版 Camp](camp-naming.md#旧服务交接)，新版激活后再转移已开启的登录自启。未知占用、前台 `serve`、不兼容或身份不符时中止，不杀进程、不改端口。 |
| 旧入口遇到更新的服务 | 复用兼容实例。新实现的 `update` 和 `repair` 在预览及持锁执行时均拒绝较低版本；显式回退只走 `rollback`。旧安装包本身不会获得这项保护。 |
| 仍有请求、授权、安装、同步，或另一入口先切换 | 忙时提示稍后重试。绑定状态目录、端口、实例与前后版本；持锁复核，旧计划失效，不强杀、不重放。 |
| 可切换 | 准备版本目录，安全停机并私有备份；原端口启动候选，核验健康、Portal、目录与同步预演，通过才激活。保留账户、密钥、客户端配置、用量和 Antigravity HTTPS 身份。 |
| 激活失败或需回退 | `RUNTIME_ROLLED_BACK` 表示已恢复旧服务；`RUNTIME_RECOVERY_REQUIRED` 表示恢复未确认，停止重试。`service rollback` 仅回到上一兼容服务，不倒退用户数据或桌面版本。 |

## 首发放行条件

| 顺序 | 必须拿到的证据 |
|---|---|
| 1 · 无凭据演练 | 非正式版本、错标签、非受保护 `main` 最新提交、缺平台、错架构、混合载荷、篡改、并发覆盖均被拒绝。只用隔离主目录、临时状态、模拟供应商和安装器，不发真实推理。 |
| 2 · 四目标签名实装 | 两个系统各 x64 / ARM64，逐个核对系统信任、签名时间戳或公证装订、实装、两种混装顺序、升级、回退、卸载和数据保留；完成许可审查和[产品实机验收](product-checklist.md)。 |
| 3 · 隔离更新演练 | 首发前使用仅限测试环境的较低版本签名安装包作为基线，不对外发布；后续使用上一正式版。测试驱动在隔离环境提供本批次清单和签名原件，验证覆盖安装、仅版本变化、错误签名、断网、缓存损坏、暂停、安装失败及重开核对。保留[不同载荷的服务升级基线](../test/cli-install.mjs)，不能用它替代 App 覆盖升级。 |
| 4 · 发布恢复演练 | 演练 GitHub 已公开而 CDN 写入失败、旧任务迟到、签名交接中断。确认可按原摘要续跑或撤回推荐后，才启用 App 正式发布。CLI 的独立发布失败不参与 App 放行。 |
| 5 · 换机授权 | 不使用旧电脑文件、登录缓存或离线密钥，在手机或新设备上授权同一批次；单独验收[发版工具恢复](#新电脑恢复发布环境)不改密钥、不触发发布，以及四目标更新验签。 |
