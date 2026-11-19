# Rockfox MS LLM Gateway

A standalone local Node.js gateway for GitHub Copilot and Microsoft 365 Copilot.
It exposes native OpenAI and Anthropic inference APIs for Codex, Claude Desktop
and VS Code Copilot. No desktop application's source, build system, profile
storage, Git history or runtime installation is included or required.

The repository owns every gateway module and its Microsoft authentication worker.
The worker calls the public API of the official pinned MSAL dependency; build
never copies files from another checkout. Install dependencies with `npm ci`,
run `npm test` and `npm run build`, then follow the configuration below.

## Current platform support (2026-11-18)

| Provider | Windows (`win32`) | macOS (`darwin`) | Notes / blocker |
|---|---|---|---|
| `github` | Supported | Supported | Uses existing `gh` keychain authentication; injected `GH_TOKEN`/`GITHUB_TOKEN` are stripped. |
| `m365` | Supported (experimental) | **Unsupported** | Uses the Copilot public client `0ec893e0-5785-4de6-99da-4ed124e5296c` via the official MSAL Native Broker. On macOS, Native Broker renewal fails with `platform_broker_error` / `AADSTS50011` (redirect URI mismatch) before Loki HTTP requests. |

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
| Background service | LaunchAgent `com.kosmos.copilot-llm-proxy` |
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
| `~/Library/Application Support/copilot-llm-proxy/` | Private independent gateway state |
| `.../app/node_modules/rockfox-ms-llm-gateway/` | Permanent independently installed package |
| `.../proxy.key` | Local gateway key; not a GitHub or M365 token |
| `.../m365-account.json` | Exact broker account binding; no access token |
| `.../claude-m365-gateway.json` | Export for Claude's official configuration window; contains local key |
| `.../gateway.log`, `.../gateway.log.1` | Current and previous bounded structured outcome logs |
| `.../service.stdout.log`, `.../service.stderr.log` | LaunchAgent startup and safe operational failures |
| `~/.codex/config.toml` | Codex selections plus existing provider/MCP/plugin configuration |
| `~/.codex/config.toml.backup-<timestamp>` | Private pre-change Codex configuration |
| `~/Library/Application Support/Claude-3p/configLibrary/` | Separate local Claude third-party profiles |
| `.../configLibrary/_meta.json` | Applied Claude profile ID and preserved profile entries |
| `.../configLibrary/<id>.json` | Gateway settings, including the local key |
| `~/Library/LaunchAgents/com.kosmos.copilot-llm-proxy.plist` | Persistent Node/CLI paths and state-directory selection |
| `~/Library/Application Support/Code/User/chatLanguageModels.json` | Default-profile model groups and model capabilities; local key is a secret reference |
| `~/Library/Application Support/Code/User/settings.json` | Agent Host BYOK enablement alongside existing preferences |

The `.../` gateway entries refer to the private state directory in the first
row; `configLibrary` entries refer to Claude's separate third-party directory.
Other applications' profiles and normal Claude cloud history are not gateway data.
Existing local state directory, command alias `copilot-llm-proxy` and LaunchAgent
name are retained for deployment compatibility. They are names only, not a
dependency on another application. Moving from an earlier scoped package requires
regenerating the LaunchAgent with this package's installed CLI path.

## Requirements and authorization

- Node.js >=22.12 on Windows or macOS; `gh` must be on PATH for GitHub requests.
- An explicitly authorized GitHub Copilot account in `gh`'s existing credential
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

Only the existing pinned `@azure/msal-node-extensions` dependency is required.
Its transitive native dependencies must be installed for **Node**, not Electron.
Normal `npm ci` runs their install scripts. An install using `--ignore-scripts`
requires `npm rebuild keytar` before broker use.
The checked-in lockfile was generated through Microsoft's public npm feed.
It contains no feed credentials or private package dependencies. In the export
environment direct `registry.npmjs.org` transport was unavailable; dependency
installation and packed-distribution installation both succeeded through that
public feed.

## Build and run

From this directory:

```sh
npm ci
npm run build
node cli.mjs init
node cli.mjs login-m365
node cli.mjs serve
```

Default address: `http://127.0.0.1:18189`. The listener is never exposed to the LAN.
Every endpoint, including health and discovery, requires the generated local key
in `Authorization: Bearer ...` or `x-api-key`. Browser origins and unexpected Host
headers are rejected. There is no unauthenticated configuration/login endpoint.

State defaults to `%APPDATA%\copilot-llm-proxy` on Windows and
`~/Library/Application Support/copilot-llm-proxy` on macOS; override it
with `COPILOT_PROXY_HOME`. State is outside the checkout, the directory is private
and sensitive files use mode `0600`. `proxy.key` is a **local gateway key**, not an
upstream credential. Only the two broker account-binding identifiers are saved
in `m365-account.json`; access tokens stay in process memory or the OS broker.
Protect backups and exported client configurations because they contain the local
key. This independent program uses the Node executable that starts it, including
for broker subprocesses. No external runtime manager or application Profile is
read or modified.

## Native APIs and explicit routing

| Client base | Model IDs | Purpose |
|---|---|---|
| `/github/v1` | Original GitHub IDs | OpenAI clients, including Codex |
| `/m365/v1` | Original Loki IDs | OpenAI clients using M365 GPT models |
| `/github/claude` | Original Claude IDs, if authorized | Claude Desktop gateway |
| `/m365/claude` | Original Claude IDs | Claude Desktop gateway |
| `/v1` | `github/<id>` or `m365/<id>` | Mixed-provider API clients |

Supported paths under the first two bases: `GET /models`,
`POST /chat/completions`, `POST /responses`, `POST /responses/compact`,
`POST /messages` and `POST /messages/count_tokens`. Claude gateway bases expose
`/v1/models` and `/v1/messages` in Anthropic's convention. The Claude-only bases
filter model discovery and reject non-Claude inference selections.
Scoped bases also implement `GET /v1/models/{model_id}` against the exact live
catalog. Anthropic SDK `beta=true` queries are accepted on model discovery,
model retrieval and Messages routes; inference forwards that query unchanged.
This preflight is required by Claude Desktop's execution SDK, not just its picker.

**Explicit M365 Desktop compatibility:** on 2026-10-28 the owner approved changing
only `cache_control.ttl: "1h"` to `"5m"` on `/m365/claude/v1/messages*`.
Desktop's Chat/Cowork runtime requests 1h caching, but Loki rejects non-5m TTLs
with HTTP 400 `invalid_body`. Cache markers, prompt content, tool schemas/results,
model selection and reasoning are preserved. Arbitrary tool input/schema objects
are not traversed or rewritten. Other TTL values and the ordinary M365/GitHub
API routes are unchanged. Cache reuse can expire sooner and require a cache
rebuild after five minutes; each adapted request records only the marker count
in its existing terminal summary. There is no automatic parameter-dropping retry.

Only use wires actually supported by the selected live model. Paths such as
compaction and token counting are forwarded, **not emulated**; upstream may reject
them. Images, tools, tool results, reasoning, prompt-cache fields, SSE and usage
stay in their original protocol. There is no lossy Chat-to-Messages or
Chat-to-Responses conversion, WebSocket upgrade, server-side conversation store,
or claim that every model supports every endpoint. Mixed discovery fails explicitly
if either provider cannot be queried; scoped discovery is independent.

Requests have a ten-minute total deadline, a 32 MiB request/JSON/event bound and
an eight-request concurrency limit. Disconnect/shutdown aborts in-flight HTTP.
Silent M365 renewal is single-flight; one disconnected caller cannot cancel
another caller's renewal. Broker operations have their own bounded subprocess
lifetime and settle after process exit. HTTP success alone is insufficient:
error/incomplete JSON and SSE domain failures are classified as failures, and
streaming success requires the protocol completion marker.

```sh
node cli.mjs models --provider github
node cli.mjs models --provider m365
node cli.mjs smoke --provider github --model gpt-6.1-sol
node cli.mjs smoke --provider m365 --model claude-haiku-5.5 --wire messages
```

Model names above are examples; inspect the current authorized inventory first.

## ChatGPT macOS app (formerly Codex)

This integration targets the application with bundle ID `com.openai.codex`, not
ChatGPT Classic or a cloud chat application's model picker.

```sh
node cli.mjs configure-codex --provider github --model gpt-6.1-sol
```

The command requires the model in the live catalog with `/responses` support.
It backs up `~/.codex/config.toml` privately, preserves existing VM providers,
MCP/plugin configuration and preferences, appends `copilot_local_github`, and
selects it. The provider uses authenticated HTTP Responses, not WebSockets.
An existing local section is not overwritten; restore the backup or edit it
explicitly to change an already configured section. Quit/reopen the app or start
a fresh session after applying configuration. Existing sessions can retain their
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

Use `--provider m365` with an exact live M365 GPT ID to select the other provider.
IDs are not interchangeable; for example, the observed M365 catalog advertised
`gpt-61-sol`, whereas GitHub advertised `gpt-6.1-sol`.

## Claude Desktop (Chat, Cowork and Code)

Claude Desktop supports an official
[third-party gateway deployment](https://claude.com/docs/third-party/claude-desktop/gateway).
This is different from attaching MCP tools or only setting Claude Code CLI's
`ANTHROPIC_BASE_URL`.

```sh
node cli.mjs export-claude --provider m365
```

This writes `claude-m365-gateway.json` in the private state directory without
overwriting standard Claude Desktop history or configuration. In Claude Desktop:

1. Enable Developer Mode under **Help > Troubleshooting**.
2. Open **Developer > Configure Third-Party Inference**.
3. Import the generated JSON, or enter provider **Gateway**, the exported base
   URL and local API key, auth scheme **Bearer**, and enable model discovery.
4. Apply Changes and Save & Restart, then choose the third-party deployment.

For the verified macOS configuration-library format, close Claude and run
`node cli.mjs configure-claude --provider m365` to add/select a local profile
directly, then reopen Claude. This preserves existing entries and backs up the
previous active-profile metadata. It refuses to replace an active bootstrap
configuration. If the installed app uses a different local format, use the
official in-app import path instead. Managed policy remains authoritative.

Expected settings, with a non-working placeholder:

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
4. Enter the **local gateway key**, not an M365 or GitHub token, in VS Code's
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

## Standalone distribution and login startup

```sh
npm pack --pack-destination /absolute/output/directory
npm install --prefix /absolute/installation/directory /absolute/output/package.tgz
```

The tarball includes all gateway modules and this repository's own
`broker-worker.mjs`, which uses the official MSAL package. The installed package needs neither checkout
nor root `node_modules`. Do not distribute local state or client credentials.
Run its installed `cli.mjs`, then:

```sh
node cli.mjs install-service
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.kosmos.copilot-llm-proxy.plist"
```

`install-service` only writes/backups the LaunchAgent; it does not silently load
or restart it. The agent pins the current Node and installed CLI paths and
inherits PATH for the existing `gh` command. Generate it from the permanent
installation, not a temporary extraction directory. To stop and unload:

```sh
launchctl bootout "gui/$(id -u)/com.kosmos.copilot-llm-proxy"
```

## Daily operations and upgrades

For the verified permanent installation, set these convenience variables in
your terminal. They contain paths, not credentials:

```sh
PROXY_HOME="$HOME/Library/Application Support/copilot-llm-proxy"
PROXY_CLI="$PROXY_HOME/app/node_modules/rockfox-ms-llm-gateway/cli.mjs"
```

```sh
# Inspect the loaded service.
launchctl print "gui/$(id -u)/com.kosmos.copilot-llm-proxy"

# Restart the loaded service after an intentional update.
launchctl kickstart -k "gui/$(id -u)/com.kosmos.copilot-llm-proxy"

# Check credentials without printing tokens.
env -u GH_TOKEN -u GITHUB_TOKEN gh auth status

# Explicitly reconnect Microsoft only when required.
node "$PROXY_CLI" login-m365

# Inspect each account's current inventory.
node "$PROXY_CLI" models --provider github
node "$PROXY_CLI" models --provider m365

# Verify actual generation, not merely discovery.
node "$PROXY_CLI" smoke --provider github --model gpt-6.1-sol
node "$PROXY_CLI" smoke --provider m365 --model claude-opus-5 --wire messages
```

For an authenticated health check without exposing the key in command arguments:

```sh
node --input-type=module <<'NODE'
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
const directory = process.env.COPILOT_PROXY_HOME
  || join(homedir(), 'Library', 'Application Support', 'copilot-llm-proxy');
const key = (await readFile(join(directory, 'proxy.key'), 'utf8')).trim();
const response = await fetch('http://127.0.0.1:18189/health', {
  headers: { Authorization: `Bearer ${key}` },
  signal: AbortSignal.timeout(10_000),
});
if (!response.ok) throw new Error(`Gateway health failed: HTTP ${response.status}`);
console.log(await response.json());
NODE
```

Health reports the listener's availability, **not** both providers' credentials,
model permissions or inference readiness. Change the port if you selected a
non-default port during setup.

To update an existing installation, pack from this source package and install
the new archive into the same permanent prefix:

```sh
npm pack --pack-destination /absolute/output/directory
npm install --prefix "$PROXY_HOME/app" /absolute/output/rockfox-ms-llm-gateway-0.1.0.tgz
launchctl kickstart -k "gui/$(id -u)/com.kosmos.copilot-llm-proxy"
```

Do not regenerate the local key, repeat client setup, or replace account state
just to update code. A new Node installation/path requires regenerating the
LaunchAgent from the permanent installation. If the service is already loaded,
unload the old agent before loading the regenerated one. Do not start a second
foreground gateway on the same port.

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
- **Gateway:** `launchctl bootout` stops and unloads the agent. Its plist remains,
  so login startup is still configured. To disable future login startup, move
  only that named plist to a private backup location after unloading. Keep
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
status and safe code. It never contains prompts, response text, images, account
identifiers, URLs or credentials. Logs rotate at 5 MiB with one retained previous
file. Audit write failure stops new admission and emits a fixed stderr error.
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
