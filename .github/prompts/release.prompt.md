---
description: "准备并发布 Rockfox Camp App 正式版，跟踪 GitHub Release 和 CDN 交付结果"
argument-hint: "restore | check | current | patch | minor | major | vX.Y.Z"
---

# 发布 Rockfox Camp App

以维护者身份执行一次 App Production 发布。只发正式版，不创建 Dev、RC 或预览渠道。CLI 是 App 内置组件，随 App 更新。`pack:cli` 的私有归档仅供构建和验证，不上传到 npm、GitHub Release 或 CDN，不需要 npm 发布凭据。
先读 [发布手册](../../docs/release-and-updates.md)、[CI 规范](../../docs/ci-and-release.md)
和 [M4 清单](../../docs/product-checklist.md)。以实际执行结果为准，遇到阻塞明确停在哪一步、缺什么、怎样继续。

## 1. 核对工作区和版本

`restore` 只用于[重建 Windows 发布环境](../../docs/release-and-updates.md#新电脑恢复发布环境)。在干净的专用 `main` 检出运行 `npm.cmd run release:restore`；全新电脑使用手册中的独立入口。在可交互终端让维护者完成系统授权和登录。区分环境已恢复、发布仍被阻止（退出码 2）和恢复失败；报告后停止，不执行下面的发版步骤，不生成或轮换密钥。

所有 Git 和 GitHub 命令都用 `env -u GH_TOKEN -u GITHUB_TOKEN` 前缀。仅使用本机 `gh`，不要读取、打印或复制凭据。
Windows 若找不到 `env`，先在当前 PowerShell 会话执行 `$env:Path += ";$env:ProgramFiles\Git\usr\bin"`。

```sh
env -u GH_TOKEN -u GITHUB_TOKEN gh api user --jq .login
env -u GH_TOKEN -u GITHUB_TOKEN git --no-pager status --short --branch
env -u GH_TOKEN -u GITHUB_TOKEN git --no-pager diff --stat
env -u GH_TOKEN -u GITHUB_TOKEN git --no-pager diff --cached --stat
env -u GH_TOKEN -u GITHUB_TOKEN git ls-remote --refs origin refs/heads/main 'refs/tags/v*'
env -u GH_TOKEN -u GITHUB_TOKEN gh release list --repo Yanhu007/rockfox-camp --limit 10
node -p "require('./package.json').version"
```

- 确认 `origin` 是 `Yanhu007/rockfox-camp`，Git 提交和 GitHub 推送身份都是 `Yanhu007`。核对未跟踪文件，不碰无关工作。
- `check` 模式只执行只读预检和 CDN 预览，不提交、不改配置、不打标签、不签名、不发布。报告结果后停止。
- `current` 使用尚未发布的仓库版本。首次发布不自动加一。`patch`、`minor`、`major` 分别递增修复、次版本、主版本，低位清零；明确版本用 `vX.Y.Z`。禁止降级、前导零、预发布或构建后缀。
- 没有明确目标时，给出当前版本、上个正式版和推荐版本，只让维护者选一次。未获正式发布授权时止于只读检查。
- 已有同名标签，先查原 Actions 运行、标签实际提交、GitHub 资产及 CDN 指针。不得重建、移动或删除标签，按第 4 节恢复。

## 2. 准备可发布提交

1. 从上一个可达正式标签至目标提交读取变更；首发从初始提交开始。用英文按功能、修复、破坏性变更、改进、文档分类整理发布说明，注明迁移、重启影响和升级失败时的恢复方式，不臆测未验证的能力。GitHub 由工作流自动生成发布说明，不新建第二份 Release。
2. 如需升版，使用 `npm version <X.Y.Z> --no-git-tag-version --ignore-scripts`，同步 `apps/desktop/Cargo.toml` 和 `apps/desktop/Cargo.lock` 中的本产品版本。核对根包仍为私有、Tauri 仍引用根版本、命令和包名未变。不顺带升级依赖。
3. 执行 `npm run build`、`npm test`、`npm run pack:cli`、`npm run verify:cli`，按 CI 规范从隔离安装的内置归档运行双浏览器回归。只使用临时主目录、模拟供应商与隔离端口，不启动真实用户的服务，不触发上游推理。
4. 逐项核对差异，仅暂存获准文件，禁止 `git add .`。有变更才提交，使用英文 Conventional Commit 和仓库要求的 trailer。按维护者已授权的合入方式送达 `main`，不强推、不绕过保护；没有合入授权时停止。
5. 重新核对工作区干净、`HEAD` 等于受保护的远端 `main` 最新提交。普通推送和 PR 不启动 Actions，不要等待主线 CI，也不要自动触发手动的 `Gateway Checks`。App 检查随正式标签运行。

## 3. 正式发布

在干净的版本检出中执行，macOS 用 `npm`。版本示例须替换为实际目标，不能照抄。

```powershell
npm.cmd run release:check
node .\scripts\production\cdn.mjs --dry-run
```

预检有缺项则停止。首次接入或轮换时，按[授权表](../../docs/release-and-updates.md#infisical-与-r2)核对 Rockfox 组织的 `rockfox-production` 单一机器身份、四个发布环境的 OIDC 绑定和五个独立项目。组织角色为 `No Access`，仅临时授权项目为 `Member`，四个长期项目为 `Viewer`。不查看密钥值。预检只校验配置，不能证明云端读取成功。不要自行打开发布开关或更改仓库保护。预检通过后运行一次：

```powershell
npm.cmd run release:production -- vX.Y.Z
```

- 由本机助手创建并仅推送本次带注释的标签。不要手动推送所有标签、另行触发发布、重复运行助手或手工上传制品。
- 跟踪原 Actions 运行。`Windows signing` 的 `Authorize in Infisical` 步骤开始时立即通知持证人，给出运行链接、授权项目 `rockfox-camp-windows-approval`、`prod` 环境、当前 `CAMP_SIGN_…` 项名和剩余时间。持证人只在 Infisical 将 `PENDING` 换成手机刚刷新的码并保存一次。不要代填或查看值，禁止在终端、聊天、工作流参数、文件或日志中收集验证码。
- Windows 作业自动封装签名并交给两种架构实装。等待汇总、GitHub 正式版和 CDN 依次完成，不代替工作流直接发布；发起电脑可以离线。

## 4. 核对结果与处理失败

成功必须同时满足：远端标签解析到目标提交、对应工作流的 `sign-windows`、`github-release` 和 `cdn` 作业成功、GitHub 最新正式版不可变且四个签名安装器及证明齐全、`https://cdn.rockfoxai.com/apps/camp/production/latest.json` 和版本文件均已回读验证。只打标成功或只看到 Release 都不算完成。

核对 `CDN retention` 记录的保留版本和源站确认移除数量。没有第三个成功版本时应为零。若更新指针已回读、清理未完成，分开报告两者；先核实原运行和线上状态，只续跑该 `cdn` 作业，不从本机直接删除对象。

中断时先核对实际状态。授权超时仅在原运行重试失败作业，重新通知新的授权项，绝不重放验证码。部分上传、状态不明或摘要不符时停止并报告。已完成签名时不重签、不覆盖历史制品、不清空存储桶。

最后用中文给出版本、提交、Actions 与 Release 链接、各渠道状态、失败原因和必要的下一步。不输出秘密、个人路径或未脱敏的日志。
