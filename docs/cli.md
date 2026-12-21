# Rockfox Camp CLI 命令手册

此处只列已接入的命令，参见[实施进度](product-checklist.md)。从源码使用 `node cli.mjs` 代替 `rockfox-camp`。当前 `rockfox-camp-cli` 还没有正式发布到 npm。

## 本机服务

```sh
rockfox-camp doctor
rockfox-camp setup
rockfox-camp status --json
rockfox-camp portal --page clients
```

- `setup` 优先连接已运行的 Camp。新用户确认后初始化并在后台启动。`start` 显式启动或复用，`serve` 保留为前台运行。启动后会按原规则同步受管模型目录。
- `status` 和 `doctor` 可在离线时运行，不创建状态或拉起服务。`--version` 查看 CLI 版本。若旧服务占用端口但不支持控制通道，先核实启动方式，按[部署手册](deployment.md)处理；不会自动强停旧进程。
- `stop`、`restart` 需要确认。授权、请求、同步或安装进行中时拒绝停止，不会关闭外部客户端。重启沿用状态目录和当前端口。
- `portal` 在系统浏览器中打开 Admin Portal；`--print-url` 仅输出地址。`--page` 可选 `overview`、`connections`、`models`、`clients`、`usage`、`diagnostics`、`settings`。服务已停时须显式启动。

## 总览和系统信息

`overview` 列出当前工作台、供应商、客户端数量、健康建议和近期请求；`health` 仅返回健康分析。`system info` 显示当前运行时、平台能力、限制和路径，`service status` 查看服务与登录启动状态。离线时无法从服务核实的登录启动状态标记为未知。`status` 仅查询轻量摘要，不刷新账户或客户端。

## 供应商与账户

```sh
rockfox-camp providers list
rockfox-camp accounts list --refresh
rockfox-camp accounts login --provider github-personal
rockfox-camp accounts reauth --provider github-personal --account octocat
rockfox-camp accounts status --provider github-personal
rockfox-camp accounts cancel --provider github-personal
rockfox-camp accounts default --provider github-personal --account octocat
```

`accounts assign` 为待分类账户指定供应商，`accounts remove` 移除指定账户，两者都使用 `--provider` 和 `--account`。删除 GitHub 账户会让本机 `gh` 退出该账户。非交互操作需要 `--confirm`，登录只返回当前进度，用 `accounts status` 跟踪。一次性验证码仅显示在交互终端，不写入 JSON 或日志。Windows M365 更新认证时须在系统授权框选择原绑定，其他身份不会作为该账户保存。

## 模型目录与测试

```sh
rockfox-camp models list --wire responses --search codex
rockfox-camp models refresh --provider github-personal --account octocat
rockfox-camp models compare --left github-personal/octocat --right github-emu/work_emu
rockfox-camp models show --model github-personal/octocat/gpt-6.1-sol
rockfox-camp models test --provider github-personal --account octocat --model gpt-6.1-sol --wire responses
```

新命令默认查询统一目录，按完整模型 ID 选择。`models list` 和 `models refresh` 复用 Portal 分页校验，支持 `--category`、`--wire` 和 `--search`。对比不改变默认账户。`models test` 仅在确认后调用上游，可能消耗额度；支持 `responses`、`messages`、`chat`、`embeddings`、`images`、`decisions`、`systemone`。只支持一个协议时自动选择，否则要求指定。原 `models` 无子命令调用和 `smoke` 保留兼容语义。

## 命令约定

`rockfox-camp help` 查看命令，`rockfox-camp portal --help` 查看单项用法。默认通过私有状态目录发现服务，指定 `--port` 时要求已有实例端口匹配。`COPILOT_PROXY_HOME` 仅改变状态目录，不隔离客户端配置。

`--json` 输出单个 `{version, ok, data}` 或 `{version, ok, error, next?}`，进度写入标准错误。`--json`、`--no-input` 或无终端时均不交互；缺少确认直接失败，检查影响后按需加 `--confirm`。退出码：`0` 成功、`1` 操作失败、`2` 参数不合法、`3` 需要授权、`4` 需要确认、`5` 服务不可用、`6` 状态冲突、`130` 用户取消。
