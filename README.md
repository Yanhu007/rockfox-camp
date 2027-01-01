# Rockfox Camp

<img align="right" src="admin/camp.svg" width="88" height="88" alt="">

Rockfox Camp is a personal AI workspace for connecting models, setting up and
launching AI agents, and tracking usage.

Its local Node.js gateway connects to GitHub Copilot, Microsoft 365 Copilot, Zhipu GLM and Agnes AI
and exposes native OpenAI and Anthropic inference APIs for Codex, Claude Desktop,
VS Code Copilot and [Google Antigravity](#google-antigravity-app-and-cli).
The gateway and CLI do not depend on a desktop application, its profile, or its runtime.
The optional Rockfox Camp desktop shell uses the same local server and Portal.

The repository owns every gateway module and its Microsoft authentication worker.
The worker calls the public API of the official pinned MSAL dependency; build
never copies files from another checkout. Install dependencies with `npm ci`,
run `npm test` and `npm run build`, then follow the configuration below.

## 工程与运维手册

| 任务 | 仓库文档 |
|---|---|
| 查看产品规划 | [Rockfox Camp CLI 与 App：共享服务、使用体验与发布计划](docs/product-plan.md) · [实施 Checklist](docs/product-checklist.md) |
| 查看远程访问规划 | [一期：服务器本机生成密钥，客户端手动接入；二期：远程密钥门户（Hold）](docs/remote-gateway.md) · [实施计划与验收](docs/product-checklist.md#远程网关与密钥门户) |
| 查看产品遥测规划 | [Rockfox 多产品遥测方案与 Camp 统计口径](docs/telemetry.md) · [实施计划与验收](docs/product-checklist.md#产品遥测) |
| 使用 CLI 管理本机服务 | [CLI 命令手册](docs/cli.md) |
| 构建并隔离验证桌面应用 | [桌面开发版](docs/ci-and-release.md#桌面开发版) |
| 下载品牌标志 | [Rockfox 与 Camp 原图、尺寸、浅色和深色版本](docs/brand/README.md) |
| 设计和评审变更 | [架构、开发与管理后台 UX 规范](docs/engineering-handbook.md) |
| 添加、安装与管理客户端 | [我的客户端与安装](docs/deployment.md#我的客户端与安装) · [接入中心设计与路线图](docs/client-hub.md) |
| 选择回归用例、判断验收范围 | [测试规范](docs/engineering-handbook.md#测试规范) |
| 安装、配置、排障或回滚 | [macOS / Windows 部署手册](docs/deployment.md) · [Windows M365 专项实践](docs/windows-m365-best-practices.md) |
| 检查候选版本、交付安装包 | [CI 与发布规范](docs/ci-and-release.md) · [新 Windows 电脑恢复发布环境](docs/release-and-updates.md#新电脑恢复发布环境) |

These guides live in the source repository, not in the runtime tarball.

## Current provider model

The gateway registers independent Provider types. Each Provider has its
own account collection, default account and scoped endpoint; account identity
is always `(providerId, account)`, never a flattened GitHub login.

| Provider ID | Identity source | Windows (`win32`) | macOS (`darwin`) | Notes |
|---|---|---|---|---|
| `microsoft-ghe` | `microsoft.ghe.com` accounts in the `gh` keychain | Supported | Supported | Uses the host-specific keychain token. Copilot origin can be overridden with `ROCKFOX_MICROSOFT_GHE_COPILOT_API_ORIGIN`. |
| `msft-ghe` | `msft.ghe.com` accounts in the `gh` keychain | Supported | Supported | Uses the host-specific keychain token. Copilot origin can be overridden with `ROCKFOX_MSFT_GHE_COPILOT_API_ORIGIN`. |
| `github-emu` | `github.com` account classified as `emu_user` | Supported | Supported | Classification comes from authenticated `/user` metadata and is persisted; the Admin console can correct an unclassified mapping. |
| `github-personal` | Other `github.com` accounts | Supported | Supported | Independent of the EMU collection even though both share the `github.com` keychain host. |
| `m365` | Microsoft Native Broker bindings | Supported (experimental) | **Unsupported** | Supports multiple broker account bindings. Uses public client `0ec893e0-5785-4de6-99da-4ed124e5296c`. |
| `zhipu` | Zhipu API key | Supported | Supported | Each key has its own local account ID. Supports native Chat Completions, Responses and Messages. |
| `agnes` | [Agnes AI API Key](https://www.agnes-ai.com/zh-Hans/docs/quickstart) | Credential Manager | Keychain | One local account per key. Models come from the authenticated `https://apihub.agnes-ai.com/v1/models` catalog. |

The GHE Providers use the data-residency API endpoints advertised by each host's
Copilot metadata: `https://copilot-api.microsoft.ghe.com` and
`https://copilot-api.msft.ghe.com`. A successful `gh` login does not override
organization policy; if the host rejects the Copilot feature, the scoped route
returns `COPILOT_FEATURE_NOT_AUTHORIZED` and unified discovery keeps the other
accessible Providers.

Injected `GH_TOKEN`/`GITHUB_TOKEN` values are stripped before every `gh`
operation. A Provider-specific request can never reuse another Provider's
selected token.

Historical macOS M365 results below used the former CLI public client
(`aebc6443-996d-45c2-90f0-388ff96faa56`), which Microsoft 365 now blocks on
production (`403 / access_blocked`) and MSIT
(`403 / copilot_cli_entra_access_disabled`). On unsupported hosts (`darwin` /
non-Windows), the gateway omits `m365` from `/health` and mixed `/v1/models`
discovery and rejects `m365` CLI/HTTP operations at admission with
`503 M365_PROVIDER_DISABLED` before reading or mutating stored credentials.
Existing state files and client backups are preserved without silent fallback.

For the Windows deployment and client-configuration runbook, including verified
Secret Storage, Codex model-selection and request-size pitfalls, see
[Windows M365 best practices](docs/windows-m365-best-practices.md).

### 智谱 GLM

打开「供应商连接 → 添加账户 → 智谱 GLM」，粘贴[智谱 API Key](https://docs.bigmodel.cn/cn/coding-plan/notice/api-key-management) 并保存。**只填密钥，不需要选择套餐或填写接口地址。** 个人编程套餐用户从[个人套餐页面](https://bigmodel.cn/apikey/coding-plan-per)生成密钥。密钥的使用范围和计费以智谱为准，编程套餐限本人在[指定工具](https://docs.bigmodel.cn/cn/coding-plan/tool/others)中使用；标准密钥不抵扣编程套餐额度。

每把密钥对应一个本机账户（如 `key-1`）。保存或刷新只读取内置模型目录，不发送推理请求，也不代表密钥已验证。点击该账户的「更多 → 接入说明」查看本机地址。客户端只使用 Camp 本机密钥，不填智谱密钥。

| 接入方式 | Camp 本机接口 | 模型 ID |
|---|---|---|
| 统一 Gateway | `/v1` | `zhipu/key-1/glm-5.4` |
| 指定账户 | `/providers/zhipu/accounts/key-1/v1` | `glm-5.4` |

Camp 按请求协议使用智谱官方端点，不转换协议，不在失败后尝试其他地址或密钥：

| 官方接入指南 | 协议 | 智谱上游地址 |
|---|---|---|
| [Codex / Codex CLI](https://docs.bigmodel.cn/cn/coding-plan/tool/codex) | Responses | `https://open.bigmodel.cn/api/v1/responses` |
| [Claude Code](https://docs.bigmodel.cn/cn/coding-plan/tool/claude) | Messages | `https://open.bigmodel.cn/api/anthropic/v1/messages` |
| [其他兼容工具](https://docs.bigmodel.cn/cn/coding-plan/tool/others) | Chat Completions | `https://open.bigmodel.cn/api/coding/paas/v4/chat/completions` |

Codex 在「客户端接入」使用统一 Gateway 或指定智谱账户。Claude Code 使用 `ANTHROPIC_BASE_URL=http://127.0.0.1:18189/providers/zhipu/accounts/key-1`（端口和账户按实际替换，不加 `/v1` 或 `/claude`），`ANTHROPIC_AUTH_TOKEN` 填本机 `proxy.key` 的内容，重启后用 `/model glm-5.4` 选择模型。这与 Claude Desktop 的专用配置不同。

## Configuration at a glance

Historical macOS snapshot (2026-10-28, superseded for `m365` on macOS by the
2026-11-18 Windows-only M365 boundary above; `github` remains active on macOS).
These are configuration examples, not promises
that a model will remain available to every account.

| Component | Current setup |
|---|---|
| Local listener | `http://127.0.0.1:18189`, authenticated, loopback only |
| ChatGPT/Codex app | Bundle ID `com.openai.codex`; provider `copilot_local_github` |
| Codex inference | `http://127.0.0.1:18189/github/v1`, Responses over HTTP |
| Codex selected model | `gpt-6.1-sol`; existing reasoning preference preserved |
| Claude Desktop | Official third-party deployment, provider `gateway` |
| Claude gateway URL | `http://127.0.0.1:18189/m365/claude` (**no** trailing `/v1`) |
| Claude model inventory | 10 M365 Claude IDs; Opus 5.5 and Opus 5 verified |
| VS Code Copilot | Custom Endpoint group `M365 Claude Local`; 10 Claude models for sidebar chat and Agent |
| VS Code transport | Native Messages; full URL `http://127.0.0.1:18189/m365/claude/v1/messages` |
| VS Code credentials | Native Secret Storage reference; no plaintext key in model JSON |
| Desktop cache compatibility | M365 Desktop route only: explicit 1h TTL becomes 5m |
| Background service | Rockfox Camp Server · LaunchAgent `com.rockfox.camp.server` |
| Previous VM setup | Existing provider/tunnel retained; not needed by this gateway |

```text
ChatGPT/Codex app
  -> local /github/v1/responses
  -> existing gh credential store
  -> GitHub Copilot

Claude Desktop third-party deployment
  -> local /m365/claude/v1/models and /v1/messages
  -> exact-account MSAL Native Broker
  -> Microsoft 365 Loki

VS Code Copilot sidebar / Agent
  -> Custom Endpoint, Messages API, local /m365/claude/v1/messages
  -> local gateway key from VS Code Secret Storage
  -> Microsoft 365 Loki through the same broker-owned gateway
```

### Files and ownership

All paths below are outside the source checkout. Never attach credentials,
client configurations or their backups to an issue or distribute them with the
package.

| Location | Purpose |
|---|---|
| `~/Library/Application Support/Rockfox/Camp/State/` | Private independent gateway state |
| `~/Library/Application Support/Rockfox/Camp/Server/<state-id>/current/` | Verified service runtime, separate from user data |
| `.../proxy.key` | Local gateway key; not an upstream credential |
| `.../provider-accounts.json` | GitHub host/account classification, each Provider default and the legacy `/github` mapping; no token |
| `.../zhipu-accounts.json` | Private Zhipu API keys and local account IDs. Not included in service backups; never share this file. |
| `.../github-account.json` | Legacy default GitHub login used for migration; no token |
| `.../m365-accounts.json` | Multiple exact broker bindings plus opaque local IDs and labels; no access token |
| `.../m365-account.json` | Legacy/default M365 binding kept for migration compatibility; no access token |
| `.../agnes-accounts.json` | Ordered local account IDs and verification times, default first. No API keys. |
| `.../claude-m365-gateway.json` | Export for Claude's official configuration window; contains local key |
| `.../gateway.log`, `.../gateway.log.1` | Current and previous bounded structured outcome logs |
| `.../model-catalog-cache.json` | Per-account catalog snapshots, refresh times and error state |
| `.../usage-daily.json` | Local UTC daily aggregates, deduplication identifiers and retention settings |
| `.../service.stdout.log`, `.../service.stderr.log` | LaunchAgent startup and safe operational failures |
| `~/.codex/config.toml` | Codex selections plus existing provider/MCP/plugin configuration |
| `~/.codex/config.toml.backup-<timestamp>` | Private pre-change Codex configuration |
| `~/Library/Application Support/Claude-3p/configLibrary/` | Separate local Claude third-party profiles |
| `.../configLibrary/_meta.json` | Applied Claude profile ID and preserved profile entries |
| `.../configLibrary/<id>.json` | Gateway settings, including the local key |
| `~/Library/LaunchAgents/com.rockfox.camp.server.plist` | Current user's verified login launcher |
| `~/Library/Application Support/Code/User/chatLanguageModels.json` | Default-profile model groups and model capabilities; local key is a secret reference |
| `~/Library/Application Support/Code/User/settings.json` | Agent Host BYOK enablement alongside existing preferences |

The `.../` gateway entries refer to the private state directory in the first
row; `configLibrary` entries refer to Claude's separate third-party directory.
Other applications' profiles and normal Claude cloud history are not gateway data.
The new default state directory starts fresh; the previous directory is not
read automatically. `rockfox-camp` is the only CLI command name. See the
[cutover plan](docs/camp-naming.md) before switching an existing installation.

## Requirements and authorization

- Node.js >=22.12 on Windows or macOS; `gh` must be on PATH for GitHub requests.
- For Zhipu, add an [API key](#智谱-glm). GitHub and Microsoft sign-in are not required.
- For Agnes, create an API key in the [developer console](https://platform.agnes-ai.com/).
  In **供应商连接 → 添加账户 → Agnes**, paste it and select **验证并保存**.
  Only model discovery runs during authorization, not inference.
- For GitHub, use an explicitly authorized GitHub Copilot account in `gh`'s existing credential
  store. Run `env -u GH_TOKEN -u GITHUB_TOKEN gh auth login` if necessary.
  The gateway strips both injected token variables before invoking `gh`. It
  obtains the credential per request without copying or modifying that store.
- M365 is currently **Windows-only** (`win32`) and requires the official MSAL
  Native Broker and WAM/Company Portal device compliance where required by the
  tenant. Run `login-m365` explicitly on Windows. On macOS, M365 operations fail
  closed with `M365_PROVIDER_DISABLED` until the Copilot-client Broker redirect
  contract (`AADSTS50011`) is resolved.
  No device-code fallback, browser-token extraction, CLI-cache reading,
  conditional-access bypass, or cross-provider fallback is implemented.
- Access remains subject to your subscription, tenant policy and service terms.
  These upstream integrations are not public API support guarantees. The M365
  provider uses the Copilot public client `0ec893e0-5785-4de6-99da-4ed124e5296c`
  with `organizations` authority, bare Loki resource scope and SDK-default
  redirects, replacing the rejected CLI public client. This does not imply a
  separately registered application or official endorsement of this gateway.

The pinned `@azure/msal-node-extensions` and `keytar` dependencies must be
installed for **Node**, not Electron. Windows reuses the native `keytar`
module already shipped with the Broker; macOS uses `/usr/bin/security`.
Normal `npm ci` runs their install scripts. An install using `--ignore-scripts`
requires `npm rebuild keytar` before using that module.
The checked-in lockfile was generated through Microsoft's public npm feed.
It contains no feed credentials or private package dependencies. In the export
environment direct `registry.npmjs.org` transport was unavailable; dependency
installation and packed-distribution installation both succeeded through that
public feed.

## Build and run

To test Agnes alongside an installed production app, run `npm ci` once in
the worktree, then `npm run dev:desktop` on Windows or macOS. [Rockfox Camp
Dev](docs/ci-and-release.md#与正式版并行运行) opens an isolated desktop window
with its own server, credentials and data. **Client files are shared.** Confirming
a connection in Dev points the installed client at Dev. To switch back, configure
it again in Production. Exiting Dev does not restore client settings.

Before starting `serve` on an existing setup, review the catalog sync behavior
below and privately back up affected client files. From this directory:

```sh
npm ci
npm run build
node cli.mjs init
node cli.mjs serve
```

Use an existing authorized account or add one in the console. Only on
Windows, if you need M365, run `node cli.mjs login-m365` or use the console.

Default address: `http://127.0.0.1:18189`. The listener is never exposed to the LAN.
Every inference, health and discovery endpoint requires the generated local key
in `Authorization: Bearer ...` or `x-api-key`. Browser origins and unexpected Host
headers are rejected on those API routes. The separate local console uses an
HttpOnly same-site session and exact same-origin/Host checks instead of exposing
the gateway key to browser JavaScript.

State defaults to `%LOCALAPPDATA%\Rockfox\Camp\State` on Windows and
`~/Library/Application Support/Rockfox/Camp/State` on macOS; override it
with `ROCKFOX_CAMP_HOME`. State is outside the checkout, the directory is private
and sensitive files use mode `0600`. `proxy.key` is a **local gateway key**, not an
upstream credential. Only the two broker account-binding identifiers are saved
per M365 account in `m365-accounts.json`; `m365-account.json` remains a
legacy/default compatibility mirror. Access tokens stay in process memory or
the OS broker. Protect backups and exported client configurations because they
contain the local key. This independent program uses the Node executable that
starts it, including for broker subprocesses. The inference path does not read
client application profiles. Admin status inspection is read-only. Explicit
client setup is separate from **automatic catalog sync**: `serve` refreshes
catalogs at startup and periodically. A catalog change can update the managed
Codex model file and matching single-endpoint VS Code groups. Changing
`ROCKFOX_CAMP_HOME` alone does not isolate the user's client profiles.

### Local admin console

While `serve` is running, open the URL printed by the CLI:

```text
Admin console: http://127.0.0.1:18189/admin
```

The overview shows one-hour client metrics and a 24-hour token trend across
accounts. The trend chart
filters by exact model ID across accounts without changing the overview totals.
Cache hit rate is the share of input tokens served from cache, weighted by
input volume. Missing cache data is excluded and shown as `—`. Model
discovery starts in the unified catalog. Diagnostics can filter by provider,
account, operation and outcome; the system information page is read-only.
The packaged console provides the live gateway overview, provider connection
checks, account-scoped model inventory, synthetic inference checks, client setup
status, terminal diagnostics and runtime settings. It has no external assets or
frontend build dependency. The static files under `admin/` are served directly
by the gateway and included in the package archive.
Catalog reads can use a ten-minute cache. A successful listing alone does not
prove that the last upstream refresh or inference succeeded.

**客户端接入 → 添加客户端** opens the searchable catalog. Select a client to
preview its installation, route, models and launch action. **一键接入** runs
the confirmed steps in order. New connections use the unified gateway by
default; **高级配置** lets you change the route, model or launch preference.
Existing gateway conflicts and restarts require explicit consent. Clients
appear in **我的客户端** after configuration, not just after downloading.
Removing a row does not uninstall the application or change its permissions.

On Apple Silicon Macs, supported desktop installers use pinned vendor packages
and check SHA-256, publisher, bundle ID, version and Gatekeeper before moving
the app into `/Applications`. Windows x64 and ARM64 check the pinned SHA-256
and Authenticode publisher for VS Code, Antigravity App and Claude Setup. Follow
Claude Setup's native authorization prompts; Camp rechecks the installation and
continues configuration. The desktop version of Codex uses the Store guide on
Windows. On both platforms, Codex CLI uses the complete, pinned OpenAI package
and `agy` checks the official SHA-512
and Google signature. Linux x64 can install `agy` when the official manifest
matches the pinned SHA-512 and the archive contains the expected ELF binary.
See the [platform matrix](docs/client-hub.md#当前交付范围) for launch limits.

Camp checks both the active VS Code bundle and the default user extension
directory for Copilot. Confirm it is enabled in VS Code, create the **Rockfox
Camp** Custom Endpoint group and enter the key in VS Code's password field.
Select **一键写入模型并接入** in Camp to back up and update the group without
replacing its Secret Storage reference or other groups.

**更多 → 查看详情** shows current model compatibility, pending restarts and
attributable inference over the last 24 hours of available logs. The gateway
recognizes integration credentials, not process names. Existing shared keys
remain valid but unattributed. Use **检查并修复** to review the existing
Codex or Claude route before switching to a dedicated key. Antigravity App
and CLI already use separate grants.

### Multiple Providers and accounts

In **供应商连接**, the list shows added accounts only. Open **添加账户**
and select a provider to start its sign-in flow. Each account row shows its
own catalog and inference results and lets you run either check for that account.

The console can list every account already stored in the `gh` credential store,
start a host-specific GitHub login, classify `github.com` accounts as EMU or
personal, and select an independent default for each Provider. `gh` remains the
only GitHub credential store. `provider-accounts.json` contains host/account
classification and defaults, never an OAuth token.

Selecting **添加账户** and a Provider, or choosing **更新认证**, starts
`gh auth login --hostname <provider-host> --web --git-protocol https` for
GitHub. Both EMU and Personal use `github.com`. EMU opens the Microsoft
enterprise SSO URL from `provider.loginUrl`, returning to `/login/device`;
Personal and the fixed GHE hosts use their device verification pages.
The gateway attempts to copy the one-time code before opening the browser.
Manual copy/open buttons remain available. Check the actual signed-in account
after authorization. The **默认** badge selects that Provider's unscoped
route, not an explicitly bound client. Confirming **删除账户** logs that
account out of the local `gh` host, which can affect other tools using `gh`.
The same flow can be launched for `microsoft-ghe`, `msft-ghe`, `github-emu`, or
`github-personal` from the CLI:

```sh
env -u GH_TOKEN -u GITHUB_TOKEN \
  node cli.mjs login-github --provider microsoft-ghe
```

M365 uses the same Native Broker flow as before, but each repeated
`login-m365` adds another binding. The console stores only an opaque local ID,
label and non-secret binding metadata; the account list never returns broker
binding IDs or access tokens.

For Agnes, `rockfox-camp accounts login --provider agnes` prompts without
echoing the key. Use `accounts list --provider agnes` for the local ID.
**更新认证** verifies the replacement before changing the credential; the
account ID stays the same. **删除账户** removes the system credential and local
catalog, not the key on the Agnes platform. The OS credential is scoped to
the Camp state directory. A copy of the directory alone cannot restore it.

To pin an external Agent to one Provider/account instance, use:

```text
http://127.0.0.1:18189/providers/microsoft-ghe/accounts/alice/v1
http://127.0.0.1:18189/providers/github-emu/accounts/work_emu/v1
http://127.0.0.1:18189/providers/github-personal/accounts/octocat/v1
http://127.0.0.1:18189/providers/m365/accounts/m365-<opaque-id>/v1
http://127.0.0.1:18189/providers/agnes/accounts/key-<opaque-id>/v1
```

The headers `X-Rockfox-Provider-Account` and the legacy
`X-Rockfox-GitHub-Account` can select an account on a Provider-scoped route.
Both model discovery and inference resolve the same exact tuple. CLI model,
smoke and client-configuration commands accept `--provider` and `--account`;
Codex configurations and Claude profiles therefore remain independently
addressable by Provider and account.

The root base is the unified external-Agent entry point:

```text
http://127.0.0.1:18189/v1
```

`GET /v1/models` merges every currently usable Provider/account instance and
groups the catalog by that tuple. Canonical model IDs are:

```text
microsoft-ghe/alice/gpt-6.1-sol
msft-ghe/alice/gpt-6.1-sol
github-emu/work_emu/gpt-6.1-sol
github-personal/octocat/gpt-6.1-sol
m365/m365-<opaque-id>/<m365-model-id>
agnes/key-<opaque-id>/agnes-3.0-flash
```

For backward compatibility, `/github` and `/m365` remain available. The legacy
`github/<model>` or provider-level `github-emu/<model>` aliases point only to
the persisted default account for that Provider. They are marked with
`isDefaultAlias`. Unified entries expose `provider`, `providerAccount`,
compatibility `githubAccount`, `group`, `groupLabel`, `catalogModelId` and
`isDefaultAlias`. Inference with a canonical three-part ID cannot fall through
to another Provider if the account is unknown.

The console remains loopback-only. Static access establishes an in-memory,
eight-hour HttpOnly session; Admin API requests require that cookie, an exact
`127.0.0.1:<port>` Host and the expected same-origin value for writes. The
inference APIs require `proxy.key` or an authorized integration key and reject browser
origins. The console never returns the local key, upstream tokens, request prompts,
images, response text or M365 broker binding IDs.

Model discovery and synthetic tests continue through the production gateway
routes, so the same admission, model-protocol validation, upstream result
classification and audit behavior applies. The console previews Codex and
Claude changes before confirmation and leaves restart unchecked by default.
CLI configuration commands still attempt restart. Backup restore checks both
file versions and restores managed Codex selections or Claude's active profile,
not unrelated settings. Do not share previews. VS Code manages its credential
in native Secret Storage; the console does not write plaintext keys or fabricate
secret references. The console can launch Broker login on supported hosts. A change
to service login startup from the console requires a separate native confirmation.

Overview metrics deliberately separate client inference from Admin model and
smoke checks. A success rate appears only after enough client requests to be
meaningful; low-sample checks and internal `unknown` admission records do not
dominate the activity feed.

### Usage, quota and billing

The console's **Usage & quota** view separates three sources:

1. **Copilot cycle quota** uses `/copilot_internal/user` through the existing
   `gh` credential. Only plan, entitlement, remaining quota, used percentage,
   reset time and fetch time are normalized; the Bearer token and raw entitlement
   document are never returned or persisted.
2. **Gateway-observed usage** records numeric Responses, Chat Completions and
   Messages usage from completed requests. Responses streams are sampled at
   `response.completed`; Messages streams merge `message_start` and
   `message_delta`; Chat usage is captured when the upstream supplies it.
   The summary and model totals show `—` when there are no measured requests.
   Check sample counts before interpreting zero values in protocol or time buckets.
3. **GitHub official billing** queries AI-credit and premium-request reports for
   the signed-in user or a selected organization. A 403 or 404 is retained as an
   explicit permission/not-found state and is never rendered as an empty bill.

**长期趋势** is a second view of gateway data, not a fourth billing source.
Reading it aggregates recent logs on demand (enabled by default, 90 days,
512 KiB target). Version 2 tracks a timestamp and same-millisecond identifiers
across reads. Older counts are retained, not retroactively corrected. Clearing
the aggregates preserves settings and a cutoff, not the old counts. It does
not delete audit logs. Logs rotated out before ingestion cannot be recovered.

The audit sink stores terminal metadata including account, model, protocol,
duration, first-token and numeric usage. It does not store prompts, tool arguments, images,
response text, OAuth tokens, upstream bearer tokens or raw account-entitlement
documents. Opening a model detail view reuses the live catalog already loaded by
the console; it adds no second catalog request.

## Native APIs and explicit routing

| Client base | Model IDs | Purpose |
|---|---|---|
| `/providers/{provider}/v1` | Original IDs from the Provider default account | OpenAI clients for one Provider |
| `/providers/{provider}/accounts/{account}/v1` | Original upstream IDs | OpenAI clients pinned to one Provider/account tuple |
| `/github/v1` | Original GitHub IDs | Legacy route mapped to the persisted legacy GitHub Provider |
| `/github/accounts/{login}/v1` | Original GitHub IDs | Legacy account route with compatibility classification |
| `/m365/v1` | Original Loki IDs | OpenAI clients using M365 GPT models |
| `/providers/{provider}/accounts/{account}/claude` | Original IDs that support Messages | Account-pinned Claude Desktop gateway |
| `/m365/claude` | Original IDs that support Messages | Claude Desktop gateway |
| `/v1` | `{provider}/{account}/{id}` and default aliases | Unified multi-Provider/multi-account API clients |

Copilot paths under the first two bases include `GET /models`,
`POST /chat/completions`, `POST /responses`, `POST /responses/compact`,
`POST /messages` and `POST /messages/count_tokens`. Claude gateway bases expose
`/v1/models` and `/v1/messages` in Anthropic's convention. These bases and the
Claude Desktop key require an eligible Messages model, not a name prefix.
The Desktop key also supports unified model lookup with a full
`provider/account/model` ID, including URL-encoded slashes.
Scoped bases also implement `GET /v1/models/{model_id}` against the exact live
catalog. Anthropic SDK `beta=true` queries are accepted on model discovery,
model retrieval and Messages routes; inference forwards that query unchanged.
This preflight is required by Claude Desktop's execution SDK, not just its picker.

**Agnes:** use the local gateway key with `/providers/agnes/v1` and the raw
model ID (for example `agnes-3.0-flash`), or the full ID under `/v1`. Camp
uses the selected account's API key upstream only. [Text models](https://wiki.agnes-ai.com/zh-Hans/docs/agnes-30-flash)
use native `/chat/completions`, `/responses` (Bearer) and `/messages`
(`x-api-key`); the latter does not make an Agnes model a Claude model.
[Image generation](https://wiki.agnes-ai.com/zh-Hans/docs/agnes-image-25-flash)
uses `/images/generations` and [Sys1](https://wiki.agnes-ai.com/zh-Hans/docs/agnes-sys1-10)
uses `/systemone`. Camp does not add models missing from the account's
catalog or assume unknown models support chat. GitHub quota and billing
do not apply to Agnes.

**Codex → Agnes exception:** keep `wire_api = "responses"`. Only requests to
`POST /v1/responses` authenticated with Camp's Codex integration key use the
in-process [Responses → Chat](packages/protocols/responsesToChat.mjs) and
[Chat → Responses](packages/protocols/chatToResponses.mjs) adapters. This applies
to both unified and scoped routes. Other clients, shared keys, console tests and
other providers keep their native wires. The adapter never switches accounts,
executes tools, stores conversation history or retries an inference.

Send the full history, not `previous_response_id`. Tool groups, client-side
tool discovery, custom tool input, images and call results are mapped per request.
Agnes receives `max_tokens` and, for an explicit reasoning effort, its
`chat_template_kwargs.enable_thinking` switch (`none` disables thinking).
Client metadata, cache hints and requests for encrypted reasoning or summaries
are not sent to Chat. Diagnostics show the upstream wire and omitted option
names, never their values. Optional hosted web search is disabled on this
route (`X-Rockfox-Disabled-Tools: web_search`); mandatory search fails locally
with `WEB_SEARCH_UNAVAILABLE`. Camp does not substitute a live search provider.
The adapter accepts usage-only trailers after a finish reason, including an
empty delta, but never uses them to infer success. It still requires `[DONE]`.
An output limit or content filter produces `incomplete`, not a completed tool
call. If the stream fails after text was sent, Camp reports an incomplete
answer (`upstream_error`) so Codex does not regenerate already displayed text.
Diagnostics distinguish the finish reason, trailer shape and `[DONE]` marker.

When Chat combines Codex's `::browser-complete{title="…"}` status line
with the answer, Camp restores the leading directive as a separate
`commentary` item. The answer streams separately. Inline mentions, code
examples and other directives are not stripped. A marker without an answer
or a tool call does not count as a successful answer or trigger a replay.

**Explicit M365 Desktop compatibility:** on 2026-10-28 the owner approved changing
only `cache_control.ttl: "1h"` to `"5m"` on `/m365/claude/v1/messages*`.
Desktop's Chat/Cowork runtime requests 1h caching, but Loki rejects non-5m TTLs
with HTTP 400 `invalid_body`. Cache markers, prompt content, tool schemas/results,
model selection and reasoning are preserved. Arbitrary tool input/schema objects
are not traversed or rewritten. Other TTL values and the ordinary M365/GitHub
API routes are unchanged. Cache reuse can expire sooner and require a cache
rebuild after five minutes; each adapted request records only the marker count
in its existing terminal summary. There is no automatic parameter-dropping retry.

Only use wires actually supported by the selected live model. Compaction and
token counting are **not emulated**. Outside the exceptions above, images,
tools, tool results, reasoning, prompt-cache fields, SSE and usage stay in
their original protocol. There is no WebSocket upgrade, server-side conversation
store, or claim that every model supports every endpoint. Mixed discovery can return
`partial: true` with account-specific `errors` for rejected or stale catalogs.
Treat errors as private. Accounts filtered out before discovery may be absent
without a partial marker. Verify expected accounts, `stale`, `has_more` and a
consistent `snapshot_version` before replacing a client inventory. Scoped
discovery remains independent.

Requests have a ten-minute total deadline, a 32 MiB request/JSON/event bound and
an eight-request concurrency limit. Disconnect/shutdown aborts in-flight HTTP.
Silent M365 renewal is single-flight; one disconnected caller cannot cancel
another caller's renewal. Broker operations have their own bounded subprocess
lifetime and settle after process exit. HTTP success alone is insufficient:
error/incomplete JSON and SSE domain failures are classified as failures, and
streaming success requires the protocol completion marker.

```sh
node cli.mjs models --provider github-personal
node cli.mjs models --provider github-emu
node cli.mjs models --provider microsoft-ghe
node cli.mjs models --provider github-personal --account octocat
node cli.mjs smoke --provider github-personal --model gpt-6.1-sol
node cli.mjs smoke --provider github-personal --account octocat --model gpt-6.1-sol

# Windows only
node cli.mjs models --provider m365
node cli.mjs smoke --provider m365 --model claude-haiku-5.5 --wire messages
```

Model names above are examples; inspect the current authorized inventory first.

## ChatGPT macOS app (formerly Codex)

This integration targets the application with bundle ID `com.openai.codex`, not
ChatGPT Classic or a cloud chat application's model picker.

```sh
node cli.mjs configure-codex \
  --provider github-personal --account octocat --model gpt-6.1-sol
```

The command requires the model in the account's catalog with `/responses` support.
It backs up `~/.codex/config.toml` privately, preserves existing VM providers,
MCP/plugin configuration and preferences, adds or updates
`copilot_local_github_personal_octocat`, and selects it. The provider uses
authenticated HTTP Responses, not WebSockets.
On macOS and Windows, **一键接入** defaults to starting a supported desktop
app if it is not running. Restarting a running app requires explicit consent.
For Windows Store ChatGPT / Codex, Rockfox starts the registered app and targets
only the verified desktop process for focus and graceful restart. If its
identity, running state, or window cannot be verified, Rockfox keeps the
configuration and explains which operation needs manual attention.
Start a fresh session. Existing sessions can retain their
old provider. The generated static local key is stored in this private TOML file;
upstream credentials are never sent to Codex.

The generated provider has this shape. This example deliberately contains no
working credential; use `configure-codex` rather than pasting a key into a shell
command or making the file public.

```toml
model_provider = "copilot_local_github"
model = "gpt-6.1-sol"

[model_providers.copilot_local_github]
name = "Local Copilot (github)"
base_url = "http://127.0.0.1:18189/github/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
http_headers = { Authorization = "Bearer <LOCAL_PROXY_KEY>" }
```

Keep the top-level selection before TOML tables. Do not copy the old VM
provider's `supports_websockets = true`: this gateway implements HTTP/SSE,
not WebSocket Responses.

The live provider catalog may advertise `ws:/responses` for a model even
though this package does not implement that transport. The admin console marks
that value as an upstream-declared capability and continues to label `/responses`
as the HTTP/SSE route implemented here. A WebSocket implementation in another
application or repository is not automatically part of this gateway.

On Windows only, use `--provider m365` with an exact live M365 GPT ID.
IDs are not interchangeable; for example, the observed M365 catalog advertised
`gpt-61-sol`, whereas GitHub advertised `gpt-6.1-sol`.

## Claude Desktop (Chat, Cowork and Code)

Claude Desktop supports an official
[third-party gateway deployment](https://claude.com/docs/third-party/claude-desktop/gateway).
This is different from attaching MCP tools or only setting Claude Code CLI's
`ANTHROPIC_BASE_URL`.

The M365 examples here and in the VS Code section require Windows today.
On macOS, choose an authorized provider that offers Messages.

Use **客户端接入 → 添加客户端 → Claude Desktop** for the normal setup. For
Claude-only catalogs Camp retains dynamic discovery. Desktop's [automatic
discovery](https://claude.com/docs/third-party/claude-desktop/gateway#models)
can hide other IDs. For mixed catalogs or providers such as Agnes, Camp writes
all eligible IDs in `inferenceModels` and disables discovery. It does not
rename models or set `behavesAs`. Reconfigure after the list changes. Messages
support alone does not establish native Desktop compatibility.

To export the profile for manual import instead:

```sh
node cli.mjs export-claude --provider m365
```

This writes `claude-m365-gateway.json` in the private state directory without
overwriting standard Claude Desktop history or configuration. In Claude Desktop:

1. Enable Developer Mode under **Help > Troubleshooting**.
2. Open **Developer > Configure Third-Party Inference**.
3. Import the generated JSON, or enter provider **Gateway**, the exported base
   URL and local API key, auth scheme **Bearer**, and the exported model settings.
4. Apply Changes and Save & Restart, then choose the third-party deployment.

For the verified macOS configuration-library format, close Claude and run
`node cli.mjs configure-claude --provider github-personal` if that Provider
has an eligible model. This preserves existing entries and backs up the
previous active-profile metadata. It refuses to replace an active bootstrap
configuration. If the installed app uses a different local format, use the
official in-app import path instead. Managed policy remains authoritative.

Example for a dynamically discovered catalog, with a non-working placeholder:

```json
{
  "inferenceProvider": "gateway",
  "inferenceGatewayBaseUrl": "http://127.0.0.1:18189/m365/claude",
  "inferenceGatewayApiKey": "<LOCAL_PROXY_KEY>",
  "inferenceGatewayAuthScheme": "bearer",
  "modelDiscoveryEnabled": true
}
```

The app appends `/v1/models` and `/v1/messages` itself. Do not add another `/v1`
to this gateway base. Configuring `~/.claude/settings.json` alone changes Claude
Code CLI settings; it does not replace this desktop deployment configuration.

This mode uses Claude's separate local `Claude-3p` data area. Standard cloud
conversations do not automatically become local third-party conversations.
To return, select normal Anthropic sign-in; keep the existing configuration and
history. Do not copy upstream tokens into the app, alter managed enterprise
policy, or overwrite the normal desktop config to simulate gateway support.
MDM policy can take precedence over local settings.

API smoke tests do not establish native UI, Cowork VM networking, caching or
every Claude tool's compatibility. In particular, verify that the installed
Desktop's guest/host gateway transport can reach the loopback address before
claiming Cowork acceptance. See the official
[single-machine setup](https://claude.com/docs/third-party/claude-desktop/installation#single-machine-setup).

## VS Code Copilot sidebar and Agent

Verified with VS Code 1.144 and its bundled GitHub Copilot 0.72. No additional
model-provider extension is needed. This changes VS Code's current user
configuration, not repository instructions or the separate Claude Code extension.

1. Back up `settings.json` and `chatLanguageModels.json` in the active VS Code
   user profile. Preserve all existing Copilot groups, model preferences, remote
   providers and unrelated settings.
2. Enable `"chat.agentHost.byokModels.enabled": true` in user settings. This
   allows BYOK models in local Copilot harness/Agent Host sessions in addition
   to sidebar chat. Do not override an administrator's policy if it blocks BYOK.
3. Run **Chat: Manage Language Models**, choose **Add Models > Custom Endpoint**,
   name the group **M365 Claude Local**, and select **Messages** API.
4. Enter the **VS Code key** from `vscode.key` in the private gateway state
   directory (created by `serve`), not an M365 or GitHub token, in VS Code's
   API-key password field. For an existing group, use its gear menu to set or
   update the API key. The resulting `apiKey` value is a generated
   `${input:chat.lm.secret.<id>}` reference to native Secret Storage. Do not
   handcraft an unresolved reference or paste the key into model JSON.
5. Add explicit entries from the gateway's current Claude catalog to
   `chatLanguageModels.json`. Use the full Messages endpoint, as in the example
   below. The newer Custom Endpoint provider replaces deprecated
   `github.copilot.chat.customOAIModels` configuration.
6. In sidebar chat, select a model labeled **(M365 Local)**. Switch to **Agent**
   and confirm the same model is selectable. For a separate local Copilot
   harness session in the Agents window, check that session's own model picker.
   Configuration is usually watched live; reload the window only if the new
   group fails to appear.

Example model entries for a group created through the official API-key UI:

```json
{
  "name": "M365 Claude Local",
  "vendor": "customendpoint",
  "apiType": "messages",
  "models": [
    {
      "id": "claude-sonnet-5.5",
      "name": "Claude Sonnet 5.5 (M365 Local)",
      "url": "http://127.0.0.1:18189/m365/claude/v1/messages",
      "toolCalling": true,
      "vision": false,
      "contextWindow": 1000000,
      "maxOutputTokens": 8192
    },
    {
      "id": "claude-haiku-4.5",
      "name": "Claude Haiku 4.5 (M365 Local)",
      "url": "http://127.0.0.1:18189/m365/claude/v1/messages",
      "toolCalling": true,
      "vision": false,
      "contextWindow": 200000,
      "maxOutputTokens": 8192
    }
  ]
}
```

The example omits `apiKey` deliberately: retain the generated secret reference
from the UI rather than replacing the entire group. The verified local group
contains all 10 current Claude IDs, not just these two examples.

`toolCalling: true` is required for Agent model selection. Actual tool generation
was verified for all 10 models, using automatic tool choice where needed; a
tool-call/result/final-answer round trip was also verified with Sonnet 5.5.
Do not use forced tool choice as the sole capability test: the 5.5 Opus/Sonnet
probes rejected that request shape but generated tool calls with automatic
selection. Preserve the upstream rejection rather than dropping tools.

`contextWindow` comes from the live provider catalog: 1,000,000 for the observed
nine newer models and 200,000 for Haiku 4.5. `maxOutputTokens: 8192` is a
conservative **client-configured output budget**, not a discovered upstream
maximum. Vision is intentionally disabled in this VS Code configuration; that
does not claim the upstream model lacks image support. Adaptive thinking and
extra effort parameters are not enabled merely from the model name.

Messages defaults to `x-api-key` authentication, which the local gateway accepts.
Use the full endpoint URL: unlike Claude Desktop's gateway base field, this
model field includes `/v1/messages`. The shared M365 Desktop route applies its
documented 1h-to-5m caching adaptation if a client supplies 1h cache markers.

### VS Code scope and rollback

The verified files belong to the default local VS Code profile. Other named
profiles, VS Code Insiders, SSH/WSL/remote hosts and remote Agent sessions may
use different configurations. `127.0.0.1` on a remote execution host is not this
Mac; this setup does not publish the gateway to the LAN or alter remote tunnel
credentials. Choose the local Copilot harness for the verified local route.

To undo, remove only the **M365 Claude Local** group through Manage Language
Models (including its stored key), and restore/remove the added Agent Host
BYOK setting as appropriate. Alternatively restore the exact pre-change private
backups after closing the editor; that also rolls back later unrelated edits.
Do not remove existing built-in or remote Copilot groups. The gateway, Codex
and Claude Desktop configurations are independent and continue to work.

## Google Antigravity App and CLI

The launcher uses the [Enterprise Gateway environment](https://docs.cloud.google.com/gemini/enterprise/docs/ai-developer-tools/connect-enterprise-gateway)
with the `openai` wire protocol. It offers Chat Completions models on existing
Rockfox accounts, including Agnes. Camp excludes hidden or disabled models and
models that explicitly lack streaming or tool calls. Access and
billing follow that provider, not Google's reference Vertex AI deployment.

With Rockfox running, open **客户端接入** and choose **Google Antigravity App**
or **Google Antigravity CLI**. New configurations default to **统一 Gateway**.
Choose a full `provider/account/model` to pin a model, or leave all eligible
instances available. Default aliases are excluded. For one account, select the
provider/account and use raw model IDs. Saved routes are not switched automatically.
**仅保存** saves that client's selection in Rockfox only.
**保存并启动** starts the App or opens an independent `agy` terminal. If the App
is already running, save your work before confirming **保存并重启 App**. Rockfox
requests a normal quit and never force-kills the App. For subsequent launches,
open **配置** and choose **启动 App**, **重启 App** or **新建会话**. Opening the
drawer only checks the saved selection against the current catalog.

Alternatively, expand **手动启动命令** and run the command from the Rockfox
installation directory with the same state directory and port:

```sh
node cli.mjs antigravity --client app
node cli.mjs antigravity --client cli --model agnes/ACCOUNT/agnes-3.0-flash -- --no-server
node cli.mjs antigravity --client app --provider github-personal --account ACCOUNT
node cli.mjs antigravity --client cli --provider github-personal --account ACCOUNT --model MODEL_ID -- --no-server
```

Replace `ACCOUNT` and `MODEL_ID` with the account ID and original model ID.
Pass `agy` arguments after `--`. The launcher needs OpenSSL and either a
recognized Antigravity App (2.15.0+) or `agy` (1.2.15+, Windows x64/ARM64,
macOS ARM64 or Linux x64) on PATH or in the platform's installation directory.
Google sign-in and gateway mode are mutually exclusive. Fully quit the App
before manual launch.
Do not override managed settings. Rockfox does not sign you out. CLI quick
launch requires a graphical session, Terminal on macOS or `x-terminal-emulator`
on Linux, and an `agy` version supporting `--no-server`.

Rockfox owns one loopback HTTPS listener for `GET /v1/models` and
`POST /v1/chat/completions`. The App launches in a separate process group;
only interactive `agy` needs its terminal. The first launch creates a private
identity under `antigravity-https-<port>` in the gateway state directory.
Restart Rockfox with the same state directory and HTTP port to restore the
same HTTPS address, certificate and scoped credentials. In-flight requests
can fail; retry after service recovery. Client exit does not stop the listener.

The model menu is fixed at launch (pin one with `--model` if more than 32
qualify). Requests recheck the live catalog and reject stale or missing
models. Changing a saved selection does not reroute an existing client.
To replace the one-year TLS certificate and revoke **all** Antigravity
credentials, run `node cli.mjs rotate-antigravity --port 18189 --confirm`
against the running service, then relaunch those clients from Rockfox.
Keep the identity directory private; do not share it or install the certificate
system-wide. Before upgrading from a per-process listener, save your work
and quit the old App once, then relaunch it from the updated gateway.
Verify **Enterprise Gateway** in the client, select an eligible model, start a new
conversation and match the answer to a successful Chat request in **请求诊断**.

## Standalone distribution and login startup

```sh
npm run pack:cli
npm install -g /absolute/output/rockfox-camp-cli-X.Y.Z.tgz
rockfox-camp setup
rockfox-camp service startup --json
rockfox-camp service startup --set on
```

The tarball includes all gateway modules, the local `admin/` console assets and
this repository's own `broker-worker.mjs`, which uses the official MSAL package.
The installed package needs neither checkout nor root `node_modules`. Do not
distribute local state or client credentials. Replace the example archive path
with the one printed by `pack:cli`. Installation alone does not enable login startup.

Windows Task Scheduler runs **Rockfox Camp Server** at the current user's
interactive logon. macOS uses `com.rockfox.camp.server`. Both target the
managed runtime's `current` entry, not the checkout or the npm installation.
In **系统信息 → 后台服务**, confirm a switch change in the native dialog on
the host. Cancelling or timing out leaves the setting unchanged. The switch
only affects the next login, not the current process or tray/menu startup.
See [deployment](docs/deployment.md#设置登录启动) for local-prefix installation.

## Daily operations and upgrades

For an installed CLI:

```sh
# Check the process and the login registration separately.
rockfox-camp status
rockfox-camp service startup

# Check credentials without printing tokens.
env -u GH_TOKEN -u GITHUB_TOKEN gh auth status

# Inspect the selected GitHub accounts on macOS.
rockfox-camp models --provider github-personal --account octocat
rockfox-camp models --provider github-emu --account work_emu

# Verify actual generation, not merely discovery.
rockfox-camp smoke --provider github-personal --account octocat --model gpt-6.1-sol
```

For an authenticated health check without exposing the key in command arguments:

```sh
node --input-type=module <<'NODE'
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
const directory = process.env.ROCKFOX_CAMP_HOME
  || join(homedir(), 'Library', 'Application Support', 'Rockfox', 'Camp', 'State');
const key = (await readFile(join(directory, 'proxy.key'), 'utf8')).trim();
const response = await fetch('http://127.0.0.1:18189/health', {
  headers: { Authorization: `Bearer ${key}` },
  signal: AbortSignal.timeout(10_000),
});
if (!response.ok) throw new Error(`Gateway health failed: HTTP ${response.status}`);
console.log(await response.json());
NODE
```

Health reports the listener's availability and supported Provider IDs, **not**
their credentials, model permissions or inference readiness. Change the port if
you selected a non-default port during setup.

To upgrade within the new Camp layout, verify and install the next CLI archive,
then review and confirm the managed service switch:

```sh
rockfox-camp service update --plan
rockfox-camp service update --apply PLAN_ID
```

Do not regenerate the local key, repeat client setup, or replace account state
just to update code. The installed CLI and App share the same independent
service. Use `rockfox-camp service rollback --plan` to inspect the previous
compatible version. Do not start a second foreground gateway on the same port.

### Returning to the previous setup

- **Codex:** quit the app, then either restore the exact private backup printed
  by `configure-codex`, or switch the top-level `model_provider` and `model`
  back to the existing VM provider. Restoring a whole backup also rolls back
  any unrelated settings edited since that backup; use a surgical selection
  change if those edits must remain. Keep file permissions private. Start a
  fresh conversation after reopening. The previous provider still needs its
  own VM service, tunnel and credentials.
- **Claude:** use the deployment chooser to return to normal Anthropic sign-in,
  or select a previous third-party profile. If restoring local metadata,
  close Claude first and restore the exact `_meta.json.backup-<timestamp>`
  printed during setup. On the first local setup there may be no previous
  metadata file: use the normal sign-in/deployment chooser rather than deleting
  the third-party data directory. Standard cloud conversations and local
  third-party conversations remain separate.
- **Service:** use `rockfox-camp service startup --set off` to disable login
  startup and `rockfox-camp stop` to stop the current service. Keep
  private state, account binding, logs and client backups unless deliberately
  retiring the installation. Do not delete other applications' profiles or Claude history.

## Compatibility pitfalls and fixes

| Symptom or false assumption | Root cause | Fix and evidence |
|---|---|---|
| "ChatGPT app cannot use a custom provider" | Confused ChatGPT Classic/cloud chat with the former Codex app | Verify bundle ID `com.openai.codex`; the native app and CLI generated successfully through the configured Responses provider. |
| "Claude Desktop only supports MCP, not another model backend" | Confused standard cloud mode with official third-party deployment | Use Gateway mode and its separate `Claude-3p` configuration; MCP tools and CLI environment variables are not substitutes. |
| `Gateway /v1/models` returns 404 although a plain catalog request works | Desktop appends pagination, for example `?limit=1000` | Parse and validate list pagination and cursors. Test the exact native URL, not only `/models` without a query. |
| `This deployment doesn't support this model` despite 10 visible models | Execution SDK requests model retrieval/Beta query forms beyond picker discovery | Implement exact scoped `GET /v1/models/{id}?beta=true`, accept list/Message Beta queries, and retain exact IDs. Opus 5.5 and Opus 5 passed live preflight and streamed inference. |
| Next attempt fails with `400 UPSTREAM_REJECTED` | Native Chat/Cowork execution requests `cache_control.ttl=1h`; Loki rejects non-5m caching with `invalid_body` | Owner-approved 1h-to-5m adaptation on the M365 Desktop route only. Native retry succeeded; its terminal record contained `cacheTtlAdaptations: 3`. |
| A generic 400 does not identify what to fix | Returning only `UPSTREAM_REJECTED` discarded usable failure classification | Preserve bounded allowlisted `upstreamCode`, `parameters` and `reason`; never dump the provider's raw error message, which could contain private request data. |
| M365 returns HTTP 403 `access_blocked` or `copilot_cli_entra_access_disabled` | Loki blocked the former CLI OAuth client registration by policy | Replaced the CLI public client with the Copilot public client `0ec893e0-5785-4de6-99da-4ed124e5296c` on Windows and surfaced both policy codes explicitly (`reason: "application-policy"`) instead of mislabeling them as model-entitlement errors. |
| M365 fails on macOS with `platform_broker_error` / `AADSTS50011` | Copilot public client hits a Native Broker redirect URI mismatch on macOS before Loki HTTP admission | Gate M365 to Windows (`win32`) and fail closed on macOS with `503 M365_PROVIDER_DISABLED` without reading or deleting stored credentials or silently falling back to another client/provider. |
| Fix caching by deleting all `cache_control` fields | Disables caching rather than adapting the unsupported TTL | Keep cache marker placement/content and change only explicit 1h TTLs. Never recurse into arbitrary tool schemas or input values. Generic M365 and GitHub routes remain unchanged. |
| Native Broker cannot load after dependency installation | `--ignore-scripts` left `keytar.node` missing; Electron-native binaries are also the wrong target | Install for standalone Node; rebuild the package's `keytar` after a skipped-script install. Verify actual broker load and clean subprocess exit. |
| Microsoft sign-in behaves differently inside Electron | macOS broker callback identity depends on its host | Reuse the official physical worker under standalone Node and the established client/resource. Do not introduce browser/device-code fallback or extract another CLI's credentials. |
| GitHub CLI unexpectedly uses the wrong authorization | Desktop-injected `GH_TOKEN`/`GITHUB_TOKEN` override the user's credential configuration | Remove both variables when invoking `gh`/Git; do not fall back to injected tokens after an auth error. |
| M365 rejects a seemingly equivalent GPT ID | Catalogs have different exact identities, including `gpt-61-sol` versus `gpt-6.1-sol` | Query the selected provider live and preserve its ID and advertised wire; do not invent aliases or switch providers automatically. |
| Codex keeps using the VM or fails a transport upgrade | Old conversations retain their provider; old provider also enabled WebSockets | Select the new provider for a fresh conversation and use `supports_websockets = false`. Preserve the old VM configuration for rollback. |
| Claude appears in VS Code chat but not Agent | A BYOK model without `toolCalling` is filtered from agents; Agent Host also gates BYOK sessions | Configure verified tool capability and `chat.agentHost.byokModels.enabled`; check the local session's model picker. |
| VS Code group exists but calls have no usable key | An arbitrary `${input:...}` string does not create a native stored secret | Set the group API key through its official gear/password UI, then verify the generated Secret Storage reference without printing it. |
| A VS Code custom URL resolves to the wrong wire | A bare base URL can default to Chat Completions | Set `apiType: "messages"` and the full `/m365/claude/v1/messages` endpoint; do not copy Desktop's shorter gateway-base field verbatim. |
| Claude will not start with a debugging argument | Installed build explicitly rejects CDP/network-override startup switches | Reopen normally. Use permitted native interaction, production logs and user confirmation; do not patch or bypass the restriction. |
| Reopening immediately after Quit appears to do nothing | The old process was still completing graceful cleanup/update | Wait for that exact app process to exit before opening normally; do not delete locks/state or kill unrelated processes. |
| `ConfigHealth: healthy` is treated as end-to-end success | Connection checks and picker discovery use simpler requests than actual sessions | Require a real native chat turn and its completed production outcome. A synthetic API smoke alone missed both SDK preflight and cache-TTL incompatibility. |

### Minimal debugging sequence

1. Verify the service is running, then query the selected provider's live catalog.
2. Read the fresh Claude third-party log at
   `~/Library/Logs/Claude-3p/main.log` and the gateway's `gateway.log`.
3. Distinguish admission, catalog, upstream and stream failures. A 404 can be a
   missing SDK route, not a missing upstream model; a 400 can be a parameter
   rejection, not an authorization failure.
4. Inspect the terminal summary's safe code, `upstreamCode`, `parameters` and
   `reason`. Do not infer the result from a start record or HTTP 200 alone.
5. Reproduce with synthetic input and compare the smallest relevant field.
   The observed cache control case returned 200 with default/5m caching and
   400 with 1h caching. Do not send customer prompts in reproduction scripts.
6. After a focused fix, repack/reinstall, verify the running version, retry a
   native conversation and check its matching persisted terminal outcome.

An isolated 401 probe does not establish that the user's whole turn failed:
the observed native retries included an admission 401 followed by the actual
authenticated Messages request. Treat the turn's completed request and native
result as evidence; never waive local-key verification to remove a probe error.

## Diagnostics and validation

`gateway.log` is the production JSONL sink, with one terminal summary per request:
request ID, fixed action/provider, actual outcome, last phase, duration, HTTP
status and safe code. Successful inference records also include only the exact
model ID, protocol, streaming flag and normalized numeric usage/latency fields.
Missing upstream usage remains unknown instead of being written as zero. Logs
can include a GitHub login or opaque local account ID. Treat them as private
and redact account names before sharing. Do not log prompts, response text,
images, URLs, broker binding IDs or credentials. Logs rotate at 5 MiB with
one retained previous file. Audit write failure stops new admission and emits
a fixed stderr error.
Upstream rejections additionally retain bounded allowlisted error classifications
and known parameter names; raw upstream error messages are not returned or logged.
LaunchAgent stdout/stderr contain startup and safe operational failures only.
These independent logs must be inspected separately from desktop-client exports.

```sh
npm test
npm run build
```

Tests use real loopback HTTP and temporary private files, synthetic upstream
responses, and the production audit sink. They cover protocol preservation,
completion/failure/partial streams, cancellation, timeout, concurrency, model
routing, account binding, privacy, rotation and non-destructive client setup.
The repository-owned broker worker has its own fixed-contract, credential
projection, error-classification and private IPC tests. Live catalogs and
inference must be verified separately for each account.

### Integration acceptance history, 2026-10-28

The client observations below describe the gateway integration before this
repository's independent worker extraction, not a new verification of every
client against a fresh installation. Validate the separately packed distribution
and its physical broker before deploying an update. This repository does not
include another application's implementation or its tests.

The independent extraction itself passed **43 tests** and its own build.
Its tarball was installed into a separate directory and `npm run build` was
repeated from the installed package, with no sibling checkout required.
The repository-owned worker loaded the physical official Native Broker and
settled cleanly. Using an already authorized exact account binding kept outside
the repository, the packed gateway completed a real Claude Opus 5 Messages stream:
HTTP 200, completion marker observed, persisted outcome `success`, and one
approved 1h-to-5m cache adaptation. Temporary verification state was removed.
No application source, account binding, token, exported local key, or original
repository history is part of this repository or tarball.

The packed distribution was installed outside the checkout and launched with its
generated LaunchAgent. Installed module bytes were compared with source.
GitHub catalog discovery returned 34 models; M365 returned 15, including 10
Claude models. Both GitHub GPT-6.1 Sol Responses and M365 Claude Haiku 5.5 Messages
completed real JSON and SSE requests. An invalid M365 model returned HTTP 400
and persisted `UPSTREAM_REJECTED`, not success.

The native ChatGPT/Codex app and Codex CLI both generated a test marker through
the new GitHub provider, with correlated successful production outcomes.

Claude Desktop discovery and a healthy connection initially passed, but native
conversation testing then exposed the missing SDK route/Beta handling and 1h
cache incompatibility documented above. After both fixes, the user confirmed
a successful native "say hi" response. Its production terminal record at
`2026-10-28T08:28:28.793Z` showed `action: messages`, `provider: m365`,
`outcome: success`, `status: 200`, `bytes: 4699` and
`cacheTtlAdaptations: 3`. The real 1h-request control passed through the Desktop
route with a completed stream, while the unchanged generic M365 route still
returned 400 with `invalid_body` and `parameters: ["cache_control"]`.

The pre-extraction compatibility regression suite passed 37 tests.
This establishes native short-message chat, not every tool, image,
long-context, cache-hit billing, Cowork task or VM networking outcome. Full
Cowork/Code workflows remain unqualified. The installed Claude build explicitly
rejects CDP/debug startup flags; no bypass was used. The existing cloud history
and previous VM provider remain separate/preserved.

VS Code's installed Custom Endpoint schema validated the added 10-model group,
and existing groups were preserved. The local key was stored through the
official UI as a native secret reference. All 10 models generated real tool calls;
Sonnet 5.5 completed an `x-api-key` authenticated tool-result round trip. The user
then confirmed normal replies in both the native sidebar and Agent mode.
Matching production Messages outcomes completed at
`2026-10-28T08:38:40.548Z` and `2026-10-28T08:39:25.546Z`, both HTTP 200 with
complete streams. This does not qualify every VS Code editing tool, remote
agent host, image or long-context workflow.
