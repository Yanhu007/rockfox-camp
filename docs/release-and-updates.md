# Rockfox Camp 发布与自动更新设计

> [App v0.1.0](https://github.com/Yanhu007/rockfox-camp/releases/tag/v0.1.0) 已于 2026-12-24 完成四目标签名实装、GitHub 正式发布和 CDN 交付。[发布端](../.github/workflows/release.yml)已生成更新包和清单；[客户端更新体验](#用户如何更新)仍是设计，不能把 CDN 上线当作客户端已经能自动安装。验收进度见 [M4](product-checklist.md#m4--制品与发布演练)。

**Camp 只对外发布 Production 正式版。** 不发布 Dev 或 RC，不设独立预览版、安装目录或渠道切换开关。桌面应用沿用 `com.rockfox.camp`，CLI 沿用 `rockfox-camp-cli` 和命令 `rockfox-camp`。

**App 和 CLI 分开发版。** 普通分支推送、合入 `main` 和 PR 都不自动运行 Actions。先合入版本提交，再由 Windows 本机助手推送指向受保护 `main` 最新提交的 `vX.Y.Z` 标签。正常流程只在 SimplySign 请求验证码时等人。签名和安装验收通过后，Actions 公开 GitHub 正式 Release，再更新 Cloudflare R2/CDN。交付已验收的原件，不重编、不重签。

App 构建仍用 npm 安装依赖、打包和验证共享代码。四个桌面目标使用同一份内部归档，不依赖 `rockfox-camp-cli` 在 npm 上存在、同版或可发布。[CLI 独立发布](#cli-独立发布)目前暂缓；两者共用源码版本，不要求发布节奏一致。更新任一入口都不直接替换运行中的 Camp Server。

## 发布操作

可在支持仓库提示词的编辑器中使用 [`/release`](../.github/prompts/release.prompt.md) 引导 App 发布。只核对配置用 `/release check`，或在 Windows 终端运行 `npm.cmd run release:check`。预检检查本机、工作区、远端保护、App 环境和公开变量，不查询 npm 包及发布凭据，不创建标签、不签名或发布。配置齐全不等于真实签名或分发已经成功。

版本变更经过评审并合入 `main` 后，在签名电脑的干净检出中执行下列命令。示例版本需替换为根包的实际版本。**这是正式发布命令，不是演练**：它会创建并推送带注释的标签，授权自动发布该提交。

```powershell
npm.cmd run release:production -- v0.2.0
```

1. 保持终端打开。助手再次核对干净检出与受保护 `main` 的最新提交，推送带注释标签并输出 Actions 链接。不等待分支 CI 或手动 Gateway 验证。无需手动下载、改名、传包或在 GitHub 点批准。
2. 两个 Windows 构建和 macOS 签名实装通过后，助手核验来源证明。看到 `When connected, press Enter here` 时，在 Windows 通知区域打开 **SimplySign Desktop → Connect**。只在 Certum 客户端输入手机验证码；已连接时不重复登录。确认连接成功后，回到终端**直接按回车**，不输入验证码。签名期间保持连接，遵守证书提供方的授权提示。
3. 助手自动封装并回传两个 Windows 安装器，随后由 Actions 接管。`github-release` 和 `cdn` 均成功且终端显示 `published` 才是 App 发布完成，不能据此推断 CLI 已发布。

### 新电脑恢复发布环境

**换机不等于重新签发密钥。** 在一台能使用 [WinGet](https://learn.microsoft.com/windows/package-manager/winget/) 的 Windows 电脑上，打开新的 Windows PowerShell 窗口，整段粘贴执行。无需预装 Git、Node 或复制旧电脑文件。只在系统要求时确认安装，按提示用仓库所有者账号登录 GitHub 和有相应读取权限的 Rockfox Infisical 账号。恢复不需要 SimplySign 验证码。

```powershell
& {
    $ErrorActionPreference = 'Stop'
    $path = Join-Path $env:TEMP ("camp-restore-" + [guid]::NewGuid() + ".ps1")
    try {
        Invoke-WebRequest -UseBasicParsing -Uri 'https://raw.githubusercontent.com/Yanhu007/rockfox-camp/main/scripts/production/restore-windows.ps1' -OutFile $path
        if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne '027392ed14cba159e136060d61092616705aef0c9bbdb1a19b5f4d0f41dbd81a') {
            throw 'Unexpected recovery script. Check the current release handbook on main.'
        }
        & $path
    } finally {
        if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path }
    }
}
```

[入口脚本](../scripts/production/restore-windows.ps1)补齐下表工具，克隆到 `$HOME\rockfox-camp-release`。重跑只接受同一 HTTPS 仓库、干净的 `main` 和快进更新。已有专用检出和 npm 时，也可在该目录执行 `npm.cmd run release:restore`。两种入口都重新按锁文件安装依赖，不要在有本地改动的开发目录运行。下载校验失败时重新查看 `main` 的本页；系统策略阻止脚本或安装时按组织政策处理，不关闭安全检查。维护脚本时同步更新上方 Git 原始文件的 SHA-256。

恢复只按名读取 Windows 登录邮箱、签名证书指纹、Camp 更新公钥。两项公开信息必须与 GitHub 一致，才将 `CERTUM_EMAIL` 写入 Windows 当前用户环境。已有不同邮箱时停止，不自动覆盖。私钥、密码、Apple 和 R2 凭据不下载到新电脑，不需要离线副本。前提是云端项目、授权及手机签名能力仍可用；云端密钥被删除后，脚本不能重建原密钥。

| 结果 | 含义与处理 |
|---|---|
| `Windows 发布环境已恢复`，退出码 `0` | 本机与发布配置预检通过；真实签名、实装和交付仍须独立验收。 |
| 已恢复，退出码 `2` | 本机可用，App 正式发布仍被列出的条件阻止，例如发布尚未启用。不要重新生成密钥。 |
| 恢复失败 | 根据提示核对账号、安装权限、检出目录、云端映射和指纹后重跑。不会替换旧密钥或修改发布渠道。 |

恢复和正式发布是两条不同命令。恢复不写 GitHub 或 Infisical、不改变发布开关、不创建标签。之后用 `npm.cmd run release:check` 复查，只有明确要发版时才执行正式发布命令。

### 一次性配置

在仓库 **Settings → Rules** 保护 `main`，对 `v*` 限制创建者并禁止修改和删除；开启 [不可变 Release](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases)。在 **Settings → Environments** 为 `production`、`production-macos`、`production-tauri` 和 `production-cdn` 分别配置仅允许 `v*.*.*` 标签部署，作业再严格校验正式版本。不增加重复的人工批准步骤。现有组织审批策略仍须遵守。签名机不注册为公开仓库运行器。

| 位置 | 所需配置 |
|---|---|
| Windows 签名机 | PowerShell 7、Git for Windows、支持 `gh attestation verify` 的 GitHub CLI、Windows SDK SignTool、[Certum SimplySign Desktop](https://support.certum.eu/en/cert-offer-software-and-libraries/)、Rustup 和仓库锁定的 Rust/Cargo、独立 Node（新装 24 LTS）及 Tauri CLI。换机另需 Infisical CLI。恢复入口通过 WinGet 补齐缺失的 `Certum.SmartSignSimplySignDesktop`，不自动登录或调用证书。 |
| Actions 仓库变量 | `CAMP_WINDOWS_CERT_SHA256` 为预期签名证书的 64 位十六进制 SHA-256 指纹；`TAURI_SIGNING_PUBLIC_KEY` 为 Tauri 公钥文件内容。CDN 桶、域名和目录由[发布代码](../scripts/production/identity.mjs)固定，不需要再填。 |
| Camp 更新签名 | 首次授权时用 Tauri 生成带随机密码的密钥对，核对签名后只将公钥、加密私钥、密码写入 Camp 专属 Infisical 项目。GitHub 只登记公钥和 ID，不保存私钥或密码。已有密钥时禁止自动覆盖。 |
| Infisical | 分别填写[四个项目和三个 Camp 机器身份](#infisical-与-r2)的 ID，都是仓库变量。`INFISICAL_REGION` 默认 `us`，欧洲区填 `eu`。 |

完成[首发放行条件](#首发放行条件)并确认以上权限后，最后将仓库变量 `CAMP_RELEASE_ENABLED` 设为 `true`。此开关只控制新的 App 发布，不触发 npm，也不撤回已有发布。

### CLI 独立发布

**当前暂停。** [Camp CLI · npm](../.github/workflows/release-npm.yml) 没有标签或分支推送触发器，不使用 App 的标签、签名环境、安装包、GitHub Release 或 CDN。恢复 CLI 发布时另行确认包名、所有权和 npm 当时的发布政策。

1. 单独配置 `production-npm` 环境，只允许受保护的 `main`。已登记包使用 [Trusted Publisher](https://docs.npmjs.com/trusted-publishers/)：`Yanhu007/rockfox-camp`、`release-npm.yml`、环境 `production-npm`，允许 `npm publish`。不要将 npm 权限授予 App 工作流。
2. 如果仍需首次登记且 npm 允许该方式，只为该版本设置 `CAMP_FIRST_VERSION` 和 `production-npm` 的 `CAMP_FIRST_PUBLISH_TOKEN`。不满足政策时停止，由包所有者处理首发，不发布占位版本。首发完成立即撤销并删除临时凭据与首发变量。
3. 独立开启 `CAMP_NPM_RELEASE_ENABLED=true` 后，只有仓库所有者可从 `main` 手动运行，输入与当前源码一致的 `X.Y.Z`。核对受保护 `main` 最新提交，单独生成和实装 CLI 包；只向发布作业交接该归档和收据。[发布器](../scripts/production/registry.mjs)复核提交、包名、版本、摘要以及发布后的 npm `latest` 和 SHA-512 完整性。已发布且一致时不重发，冲突时停止。

### Infisical 与 R2

**Rockfox 按用途共享密钥，各产品独立授权。** Camp 是首个使用方。其他产品接入时复用对应项目，另建只绑定自己仓库和发布环境的机器身份，不扩大 Camp 的信任范围。Camp 的更新签名密钥和 npm 发布凭据不进共享项目。

| Rockfox 项目与 `prod` 路径 | 项目 ID 变量 | Camp 机器身份与 ID 变量 | GitHub 环境 |
|---|---|---|---|
| `rockfox-production-macos` · `/macos-signing` | `INFISICAL_MACOS_PROJECT_ID` | `camp-production-macos` · `INFISICAL_MACOS_IDENTITY_ID` | `production-macos` |
| `rockfox-production-cdn` · `/` | `INFISICAL_CDN_PROJECT_ID` | `camp-production-cdn` · `INFISICAL_CDN_IDENTITY_ID` | `production-cdn` |
| `rockfox-production-windows` · `/` | `INFISICAL_WINDOWS_PROJECT_ID` | 仅换机时由维护者登录，不授予 CI 访问权限 | 无 |
| `rockfox-camp` · `/tauri-signing` | `INFISICAL_TAURI_PROJECT_ID` | `camp-production-tauri` · `INFISICAL_TAURI_IDENTITY_ID` | `production-tauri` |

Windows 项目仅存 `CERTUM_EMAIL`、`CERTUM_CERT_SHA256`，后者对应 GitHub 的 `CAMP_WINDOWS_CERT_SHA256`。不保存动态验证码或种子。Camp 项目仅存 `TAURI_SIGNING_PUBLIC_KEY`、`TAURI_SIGNING_PRIVATE_KEY` 和 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`；`assemble` 在核对制品和依赖清单后读取三项，公钥与 GitHub 不符即停止。只有签名子进程获得私钥及密码，签名后用公钥复验。

1. 在 Infisical **Access Control → Machine Identities** 为每个机器身份设置组织角色 `No Access`，只在对应项目授予 `Viewer`。[Viewer 可读整个项目](https://infisical.com/docs/documentation/platform/access-controls/role-based-access-controls)，不是按路径授权。每个项目只存本用途的配置，其他环境留空，不添加管理令牌或其他产品的私有资料。原 `rockfox` 项目不授予读取权限，也不是回退源。原项目与新项目不自动同步；轮换时须更新实际使用的项目。
2. 只启用 [GitHub OIDC](https://infisical.com/docs/documentation/platform/identities/oidc-auth/github)。Issuer 和 Discovery URL 均为 `https://token.actions.githubusercontent.com`，Audience 为 `https://github.com/Yanhu007`。将本仓库[不可变 Subject](https://docs.github.com/en/actions/reference/security/oidc#immutable-subject-claims) 的 `sub_claim_prefix` 拼接 `:environment:` 和表中对应环境名。限定 `workflow_ref` 为 `Yanhu007/rockfox-camp/.github/workflows/release.yml@refs/tags/v*.*.*`、`event_name` 为 `push`、`actor_id` 为仓库所有者 ID、`runner_environment` 为 `github-hosted`。访问令牌有效期和最长有效期均为 5 分钟；Apple、CDN 各最多使用 5 次，更新签名最多 3 次。
3. 本机预检和 `prepare` 只检查 ID 格式、项目和身份是否分开，不能证明云端授权。各作业只接收自己的项目和身份 ID。[读取器](../scripts/production/infisical.mjs)逐项按名读取并校验返回的项目、环境与路径，不展开引用或导入其他目录。macOS 读取 `CSC_LINK`（Base64 编码的 P12，不能是 URL）、`CSC_KEY_PASSWORD`、`APPLE_ID`、`APPLE_TEAM_ID`、`APPLE_APP_SPECIFIC_PASSWORD`。仅签名子进程接收完整五项，验收进程仅接收 Team ID。CDN 在不可变 GitHub Release 及其附件核对通过后才读取下表五项，不读取 `CLOUDFLARE_R2_API_TOKEN`。Windows 本机发布不需要登录 Infisical。
4. R2 凭据至少要能读取和写入 `rockfoxai-cdn` 中的 Camp 对象，不授予账户管理权限。**共享桶的目录不是权限边界。** 脚本仅允许操作本次版本清单列出的对象和正式更新指针，不列桶、不删除其他产品文件。若要求存储端也强制限制前缀，需另外部署[按前缀授权的临时凭据](https://developers.cloudflare.com/r2/api/s3/temporary-credentials/#paths)等控制。

| Infisical 名称 | 用途 |
|---|---|
| `CLOUDFLARE_R2_ACCESS_KEY_ID`、`CLOUDFLARE_R2_SECRET_ACCESS_KEY` | 仅在 AWS CLI 子进程环境中映射为 `AWS_ACCESS_KEY_ID`、`AWS_SECRET_ACCESS_KEY`。 |
| `CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_R2_DEFAULT_ENDPOINT` | 账号须为 32 位十六进制；S3 端点必须匹配 `https://<账号>.r2.cloudflarestorage.com`，不能填公开 CDN 域名。 |
| `CLOUDFLARE_R2_REGION` | 固定为 `auto`，映射至 `AWS_DEFAULT_REGION`。 |

认证或校验失败即停止，不回退到 Azure、本机配置或已注入的 AWS 密钥。凭据不写入 `.env`、`GITHUB_ENV` 或发布制品。用 `node scripts/production/cdn.mjs --dry-run` 可离线列出桶名与计划 URL；不登录、不上传，也不证明云端权限已就绪。

## 与手动 Gateway 验证的区别

[基线 `1a2e2ec` 的九项 CI](https://github.com/Yanhu007/rockfox-camp/actions/runs/50938679169) 已覆盖公共归档、四个原生安装目标和四组网关检查。[打包脚本](../scripts/bundle-desktop.mjs)默认使用 `--no-sign`；[桌面设置](../apps/desktop/src/preferences.rs)的 `Update` 调用的是 `service update`，不会联网获取新版本。[桌面依赖](../apps/desktop/Cargo.toml)尚未接入更新插件。

[首次 App 发布](https://github.com/Yanhu007/rockfox-camp/actions/runs/51351066192)使用原标签 `v0.1.0` 和提交 `e81224e`。Windows 交接超时后仅重开交接作业，用本机助手 `3af1395` 在原标签的干净检出中完成签名，未重编四个目标、未发布 npm 包。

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

```mermaid
flowchart TD
    T[先合入 main → 推送 App 正式标签] --> P[核对 main 最新提交 → 打包一次内部运行代码]
    P --> W[Windows 双架构编译和来源证明]
    P --> M[macOS 双架构签名、公证、装订和实装]
    W --> D[Actions 建立 GitHub 草稿]
    M --> D
    D --> A[本机核对两个输入 → 一次 SimplySign 验证码]
    A --> V[本机签名封装 → 自动回传 → Actions 双架构验签实装]
    V --> F[核对内部归档与四个安装包、签署更新包、生成证明]
    F --> G[GitHub 正式 Release：四个签名安装包及校验附件]
    G --> B[核对不可变附件 → 上传并回读 CDN 文件]
    B --> L[最后更新正式版 latest.json]
```

| 阶段 | 输入、行为与放行条件 |
|---|---|
| 手动网关检查 | [Gateway Checks](../.github/workflows/ci.yml) 仅接受手动触发，可选单个系统或全部系统。只读，不申请签名或发布权限，不构建桌面安装包，不是发版前置。 |
| 标签构建 | `prepare` 运行发布回归，并通过 `pack:cli` 生成一次当前 `.tgz` 与 `.camp.json`。四个原生目标均核对 CPU 架构，执行 `stage:desktop:from-cli`、Rust 测试和桌面窗口验收；Windows 另测 PowerShell 与 ACL。随后正式封装并验证签名安装包，不再另外申请一批机器制作未签名候选。历史升级基线在独立目录，仅作输入。 |
| 原生装配 | 拆开 [Tauri 编译与封装](https://v2.tauri.app/distribute/#bundling)。无密钥作业生成目标程序、运行资源、逐文件摘要和来源证明；受保护步骤只接收已核验的本批输入。正式路径缺签名或公证即失败，不能回退到日常 `--no-sign`。 |
| 签后验收 | 在对应架构 GitHub 托管机用 `verify:cli`、`verify:bundle -- --signed --upgrade-from …` 验收最终字节。核对主程序、内置 Node、Windows 原生库、Broker 装载、Portal、双顺序混装与共享服务回退。这不替代单独的旧签名 App → 新签名 App 覆盖升级验收。 |
| 汇总 | [实装记录](../test/verify-desktop-package.mjs)和[依赖清单](../scripts/inventory.mjs)只取完整作业成功的结果。检查再分发许可、签名与时间戳、公证和装订结果、SHA-256、来源证明及恢复说明。标明 Windows 外部签名环节，不把 CI 对返回文件的验收说成 CI 全程构建。 |

**复用同一套平台签名认证，单独限定 Camp 的使用权限。**

| 用途 | 签名与验收 |
|---|---|
| [macOS](https://v2.tauri.app/distribute/sign/macos/) | [签名脚本](../scripts/production/sign-macos.sh)将 Developer ID 证书导入临时钥匙串，先签内置 Node，再由 Tauri 签名、公证和装订 `.app`，封装并签名 DMG。单独公证、装订 DMG，核对 Team、Gatekeeper 及公证票据。挂载最终 DMG，从同一 `.app` 制作更新归档并复验。 |
| [Windows](https://v2.tauri.app/distribute/sign/windows/#custom-sign-command) | 沿用 Certum SimplySign 和持证人的交互授权。两架构编译结果交给受控 Windows 签名机，核验批次和输入证明，用固定 `signCommand` 签 Camp 主程序，封装当前用户 NSIS，签卸载器及最终 EXE，使用 SHA-256 和可信 RFC 3161 时间戳。保留第三方原始签名。按批次回传，托管机以 `signtool` 核对信任链、预期发布者和时间戳。无人授权时等待，不把 OTP、种子或个人会话交给 CI。 |
| 更新包 | [汇总脚本](../scripts/production/package.mjs)用 Camp 的 Tauri 更新密钥签最终 EXE、`.app.tar.gz` 和更新指针，绑定文件名和版本，并用 Minisign 复验。平台签名不能替代更新签名。首个能自动更新的客户端须内置公钥；换钥先用旧钥签发内置新公钥的过渡版。 |

Windows 的两个[签名请求](../scripts/production/windows.mjs)绑定仓库、标签、提交、运行 ID、架构及完整输入摘要。助手用 `gh attestation verify` 校验来源，再用已评审的本地配置封装。[本机签名脚本](../scripts/production/sign-windows.ps1)通过同一次 SimplySign Desktop 连接签署两种架构的主程序、卸载器及安装器。每次均按 SHA-256 指纹从当前用户证书库锁定有效证书；[SignTool](https://learn.microsoft.com/windows/win32/seccrypto/signtool) 的 `/sha1` 只用于选择该证书，文件和 RFC 3161 时间戳摘要均为 SHA-256。未生成对应架构的卸载器验签记录时，不签署安装器。连接失效即停止，不读取、保存或重放验证码。

`handoff` 作业在托管机上最多等 40 分钟。两个安装器都通过本机验签后，助手自动上传到本批次的 Release 草稿；Actions 只接收所有者上传的预期文件，核对摘要后在各自架构验签、安装并检查主程序和卸载器。公开仓库的 Actions 制品可被读者下载，不能存放任何私有资料；Windows 编译输入不是正式安装器。

签名、npm、GitHub 发布和 CDN 写入分别授权。仓库间不继承 Secrets；由持证人通过受保护环境或既有保管库授权，签名机不运行 PR 作业。工具固定到经审查版本，Actions 固定完整提交，安装依赖与执行候选都不带发布凭据，临时钥匙串和证书在退出时清理。只有写 Release 的作业获 `contents: write`，来源证明和 npm 发布按作业授予所需的 OIDC 权限。制品、日志和证明不含密钥或用户状态。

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

**保留策略（待实现）：** 新版和 `latest.json` 回读成功后，CDN 保留当前版和上一个成功发布的版本；更早版本仅按已核验的 Camp 文件清单清理，不影响 GitHub Releases。当前发布脚本没有生产删除操作。

## 发布、续跑与撤回

1. **GitHub。** [发布作业](../scripts/production/github.mjs)核对标签、批次和全部附件：四个已签名安装器、`SHA256SUMS`、`release.json`、`dependencies.json`、`provenance.jsonl`。草稿齐套后自动公开为不可变正式版，确认是 Latest 且非预发布。草稿仅用于交接，不要求人手工点发布。
2. **CDN。** 重新检查标签、提交、批次、不可变 Latest 和八个附件的名称、大小及摘要。[R2 作业](../scripts/production/cdn.mjs)上传四个安装器、两个 macOS 更新归档、四份更新签名和两份清单，逐件从对外 HTTPS 地址下载并复算摘要。全部一致才[条件写入](https://developers.cloudflare.com/r2/api/s3/conditional-operations/)已签名的 `latest.json`，首次要求不存在，后续匹配旧 ETag；回读成功才算完成。
3. **中断续跑。** 保留原运行和标签。助手意外退出、任务仍在等待且草稿为空时，重新执行同一命令。若仅上传一份或结果不明，先[核对草稿](ci-and-release.md#渠道中断后的离线核对)，不盲目覆盖。已回传两份时，在原 Actions 运行中选 **Re-run failed jobs**，不重跑成功的签名作业。冻结的 `production` 制品保留 30 天。已存在的版本文件必须逐字节相同；原件丢失或摘要冲突时停止，用新版本修复。
4. **撤回推荐。** 先以更高 `generation` 暂停自动更新并回读，再把 GitHub 推荐版恢复到上一已验版本，给问题版本加说明。若没有可回退版本，保持暂停并公告。保留原标签和资产；已安装设备不自动降级，修复走更高版本。不改变 CLI 的 npm 分发状态。

**仅本机助手需要修复时：** 同一仓库保留两个干净检出。在原标签提交的检出根目录运行 `node <已评审的助手检出>\scripts\production\local.mjs vX.Y.Z`。助手提交必须是原提交的后代，只允许[列出的本机签名工具、测试和说明](../scripts/production/windows.mjs)发生变化。此模式只连接已存在的标签；封装配置来自原提交，输入必须通过原批次来源证明。仅交接超时且草稿仍为空时，可在原运行重试 `Wait for local SimplySign batch`，不重跑已成功的原生作业。

## 用户如何更新

以下是客户端的目标体验，不是本次发布工作流提供的命令或界面。

**桌面应用。** 托盘 / 菜单栏和「桌面设置 → 版本更新」显示当前 App、运行中的服务和可用正式版。首次打开后异步检查，运行期间每 6 小时带随机延迟复查；允许手动检查、关闭自动下载和稍后提醒。退出 App 后不新建常驻进程。离线、无更新和验签失败分别提示，不阻塞工作台。

1. 原生 Rust 层只从固定入口获取适配当前架构的更高正式版本。拒绝错误产品、预发布版本、过期代次、缺件、非允许来源及重定向。校验两份清单和协议、状态兼容性；把不可变 `updater.json` 交给插件，核对其返回的版本、下载 URL 和签名与已验内容一致。
2. 在私有临时目录缓存，限制时间、体积和并发；校验长度、摘要、Tauri 签名和平台身份。展示「新版已准备好 · 重启桌面应用以更新」及「稍后」。安装前重读 `latest.json` 并重验缓存；暂停、撤回、校验失败或无法确认时不安装。浏览器 Portal 不获得任何下载执行权限，沿用[仅内置设置页可调用](../apps/desktop/src/preferences.rs)的限制。
3. 用户确认后结束 App 自己的[菜单监视器](../apps/desktop/monitor.mjs)，等待释放内置 Node 文件；不停止独立服务或外部客户端。Windows 在调用安装前落盘待核对记录，因插件安装会退出应用；macOS 仅替换可写的正确应用。重开后按实际版本、提交和载荷确认成功，不以下载完毕或安装器启动为准。失败保留诊断，提供同架构已签名 EXE / DMG 的手动恢复入口。

**CLI。** 拟新增 `rockfox-camp update check --json` 和交互式 `rockfox-camp update`，自动化沿用 `--plan` / `--apply PLAN_ID --no-input --json`。独立核对 CLI 发布证明、npm `latest`、归档完整性和当前 npm 全局安装前缀，不使用 App 的 `latest.json`。只安装更高的正式版，并从原入口复核。其他安装方式提供对应指引，不提权、不改另一份 CLI。App 不代装全局 npm 包；`status`、`doctor`、帮助和脚本不附带联网检查。

**共享服务。** 新 App / CLI 先复用兼容实例。桌面设置分别读取应用版本和 [`server.info`](../packages/server/control.mjs) 的实际运行版本，不把内置 CLI 当成系统全局 CLI。例如「桌面应用已更新至 0.2.0，本机服务仍运行 0.1.0。切换服务会短暂停止模型接入。」用户选择「切换本机服务」时，复用 [`service update`](cli.md#切换已托管的服务版本) 与[版本切换逻辑](../packages/bootstrap/transition.mjs)，不增加第三个下载器。

| 场景 | 必须发生的结果 |
|---|---|
| 已停、旧式启动项、来源未知或代次不兼容 | 已停的保持停止；运行中的不接管、不自动迁移。只有可确认的旧启动项才引导[预览迁移](deployment.md#迁移已有登录启动项)。 |
| 旧入口遇到更新的服务 | 复用兼容实例，不把旧入口自带的版本当成升级。现有 `inspectChange` 判断身份是否相同，不比较版本高低；实施时须在预览和提交两处防止 `update` 降级，回退只走 `rollback`。 |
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
| 5 · 全新 Windows 签名机 | 不使用旧电脑的文件、登录缓存或离线密钥，在干净系统上用账号和手机完成[一键恢复](#新电脑恢复发布环境)。确认重复执行不改密钥、不发布；再单独验收同一身份的 Windows 签名和四目标更新验签。 |
