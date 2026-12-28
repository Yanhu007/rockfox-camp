# Provider Adapter Guide

This guide defines the standard architecture, required metadata, client-compatibility rules, and verification checklist for adding or adapting an upstream LLM provider in Rockfox Camp.

> **Core rule**: Every provider adapter must normalize upstream differences behind Camp's unified catalog, protocol, and error contracts so that all 6 core clients (`codex`, `codex-cli`, `claude`, `vscode`, `antigravity-app`, `antigravity-cli`) work identically on macOS and Windows without client-specific hacks.

---

## 1. End-to-End Integration Map

When adding a new provider `<id>` (for example `deepseek`, `qwen`, `zhipu`, `agnes`), touch only the layers below:

| Layer | Files | Responsibility |
| --- | --- | --- |
| **Registry** | `providerRegistry.mjs` | Register immutable `PROVIDER_DEFINITIONS` entry (`id`, `name`, `shortName`, `kind`, `host`, `copilotApiOrigin`, `loginUrl`). |
| **Account Store** | `<id>.mjs` or `<id>Accounts.mjs` | Persist encrypted/private (`0600`) credentials under Camp state dir using `writePrivate`; never reuse deleted account IDs pinned by existing client configs. |
| **Upstream Adapter** | `providers.mjs`, `<id>.mjs` | Implement account listing/default resolution, live or preset model discovery, upstream URL mapping, auth header injection, and error normalization. |
| **Protocol Dispatch** | `packages/protocols/dispatcher.mjs`, `server.mjs` | Route `/v1/chat/completions`, `/v1/responses` (and `/responses/compact` if supported), `/v1/messages` (and `/v1/messages/count_tokens`), and any native vs. translated wire paths. |
| **Capabilities & Clients** | `capabilities.mjs`, `clients.mjs`, `antigravity.mjs`, `packages/core/claude-mapping.mjs` | Declare endpoint support accurately so Codex, Claude, VS Code, and Antigravity derive capabilities automatically. |
| **Admin & CLI** | `admin.mjs`, `admin/modules/accounts.js`, `admin/modules/models.js`, `admin/modules/clientHub.js`, `apps/cli/accounts.mjs`, `apps/cli/clients.mjs` | Expose account onboarding/management, catalog visibility, and client configuration targets. |
| **Tests** | `test/providerAccounts.test.mjs`, `test/auth-state-clients.test.mjs`, `test/antigravity.test.mjs`, `test/messagesChat.test.mjs`, `test/responsesChat.test.mjs` | Cover isolated account CRUD, protocol routing, client config generation, and error paths with mocked upstreams. |

---

## 2. Standard Model Catalog Contract (Critical)

Camp's model catalog is the single source of truth for **every client** (Codex `config.toml`, VS Code `chatLanguageModels.json`, Claude mapped slots, and Antigravity Tier 2 `GET /v1/models-catalog`).

Every model returned by a provider adapter **must** conform to this normalized shape:

```js
{
  id: 'model-id',
  display_name: 'Model Display Name',
  object: 'model',
  type: 'model',
  owned_by: '<provider-id>',
  vendor: '<Provider Name>',
  created: 0,
  created_at: '1970-01-01T00:00:00Z',
  catalog_source: 'live' | 'preset',
  model_picker_enabled: true,
  supported_endpoints: ['/responses', '/v1/messages', '/chat/completions'],
  capabilities: {
    type: 'chat',
    limits: {
      max_context_window_tokens: 1048576,      // REQUIRED: real total context window
      max_output_tokens: 131072,               // REQUIRED: real max output tokens
      recommended_context_window_tokens: 512000, // OPTIONAL: softer default for Codex
    },
    supports: {
      streaming: true,
      tool_calls: true,
      vision: true,                            // true only if multimodal images are supported
      parallel_tool_calls: true,               // optional
      reasoning_effort: ['low', 'high', 'max'], // include only if reasoning/thinking is supported
    },
  },
}
```

### Mandatory Catalog Rules

1. **Always populate `capabilities.limits.max_context_window_tokens` and `max_output_tokens`**:
   - If the upstream `/v1/models` endpoint omits context or output token limits, **enrich them in the provider adapter** (preset table or documented defaults).
   - **Why**: Clients such as Google Antigravity only recognize built-in families (`gemini`, `gpt`, `o1/o3/o4`, `claude`). Without explicit `maxTokens` / `maxOutputTokens` from Camp's `/v1/models-catalog` (Tier 2), Antigravity falls back to tiny defaults (4096 output tokens and a small context budget), causing immediate `no messages fit within the context token budget` failures on non-built-in model families.
2. **Accurate `supported_endpoints`**:
   - Declare only endpoints the provider actually supports natively (or explicitly translates in `packages/protocols/dispatcher.mjs`):
     - `/chat/completions` — OpenAI Chat Completions
     - `/responses` — OpenAI Responses API
     - `/v1/messages` — Anthropic Messages API
   - Do **not** advertise an endpoint that fails at runtime.
3. **Model IDs must be clean**:
   - No commas `,` or `/` in raw provider model IDs (unified gateway prefixes them as `<provider>/<account>/<modelId>`).
   - `model_picker_enabled: true` and `capabilities.supports.streaming: true` + `tool_calls: true` are required for agentic clients.

---

## 3. Client-by-Client Adaptation Checklist

Every new provider must be verified against all 6 core clients:

### 3.1 Codex Desktop (`codex`) & Codex CLI (`codex-cli`)
- **Wire protocol**: Prefer native `/responses` when supported; otherwise ensure Responses-to-Chat translation in `packages/protocols/dispatcher.mjs` is enabled and tested.
- **Context limits**: `clients.mjs` writes `context_window` (and `max_context_window` when `recommended_context_window_tokens` is set) into Codex config from `capabilities.limits`.
- **Reasoning**: Only declare `capabilities.supports.reasoning_effort` if the upstream accepts reasoning effort parameters without `400`.

### 3.2 Claude Desktop (`claude`)
- **Model name validation constraint**: Claude Desktop (1.6259.1+) validates Gateway `inferenceModels` client-side and rejects any model route name that does not look like an Anthropic model (e.g. `glm-5.4`, `deepseek-v4`).
- **Automatic mapped slots (all non-Anthropic providers)**:
  - `capabilities.mjs` (`isClaudeNativeModel`, `supportsClaudeMapping`, `supportsClaudeDesktop`) and `packages/core/claude-mapping.mjs` handle this generically for every registered non-Anthropic provider — **no per-provider hardcoding is needed in `claude-mapping.mjs`, `server.mjs`, `admin.mjs`, or `cli.mjs`**.
  - **Direct / native pass-through** is reserved for the `anthropic` provider itself, existing GitHub/M365 Copilot providers, and native `claude-*` model IDs.
  - **All other providers** whose models declare `/v1/messages` (with `streaming: true` and `tool_calls: true`) automatically expose **all** compatible models in Claude Desktop via the catalog compat route (`/providers/<provider>/accounts/<account>/claude/compat` or `/claude/compat` in unified mode). Each non-`claude-*` model is aliased as `camp-claude-sonnet-4-6--<modelId>` with `labelOverride` set to its display name (so all models appear and can be switched directly inside Claude Desktop), while native `claude-*` models keep their native IDs. Explicit single-model binding (`/claude/compat/.../<model>`) remains supported via 3 slots (`Sonnet`/`Opus`/`Haiku`).
- **Wire protocol**:
  - **Native Messages providers** (recommended, e.g. `zhipu` and future Anthropic-compatible APIs): Camp rewrites the slot name to the real upstream model ID and forwards `/v1/messages` and `/v1/messages/count_tokens` directly without translation. Models without `/v1/messages` in `supported_endpoints` (e.g. `glm-5-turbo`) are automatically excluded.
  - **Chat-translated providers** (only when upstream lacks `/v1/messages`, e.g. `agnes`): Explicitly enable Messages-to-Chat translation in `packages/protocols/dispatcher.mjs` and `capabilities.mjs`; `count_tokens` is not forwarded on translated routes.

### 3.3 VS Code (`vscode`)
- **Catalog sync**: `clients.mjs` derives `maxInputTokens` and `maxOutputTokens` directly from `capabilities.limits` when writing `chatLanguageModels.json`.
- **Capabilities**: `vision` and `tool_calls` map directly to VS Code model capability flags.

### 3.4 Google Antigravity App (`antigravity-app`) & CLI (`antigravity-cli`)
- **Wire protocol**: Requires `/chat/completions` with `streaming: true` and `tool_calls: true` (`supportsAntigravity` in `capabilities.mjs`).
- **Model metadata (Tier 2)**: Camp serves `GET /v1/models-catalog` on the local Antigravity HTTPS endpoint and syncs `models.listSource` into `~/.gemini/config/config.json` (macOS & Windows).
  - `max_context_window_tokens` → `maxTokens`
  - `max_output_tokens` → `maxOutputTokens`
  - `supports.reasoning_effort` (non-empty) → `supportsThinking: true`
  - `supports.vision === true` → `supportsImages: true`
- **No provider-specific code is needed in `antigravity.mjs`** as long as the provider catalog populates the standard fields in Section 2.

---

## 4. Upstream Request, Auth & Error Handling Rules

1. **Endpoint routing**:
   - Validate endpoint paths strictly (allowlist only, never blindly concatenate untrusted paths to upstream origins).
   - Strip hop-by-hop headers and never leak Camp's local gateway key (`Authorization`) to upstream providers.
2. **Account & secret hygiene**:
   - Store API keys/tokens with `writePrivate` (`0600`) inside Camp's state directory.
   - Never log raw API keys, auth headers, or user prompts in `gateway.log` or error payloads.
   - Keep deleted account IDs monotonically retired (`nextId++`) so old pinned client configs fail explicitly (`PROVIDER_ACCOUNT_NOT_FOUND`) rather than silently routing to a different key.
3. **Usage & streaming normalization**:
   - Ensure SSE streaming preserves upstream chunks cleanly and extracts token usage (`inputTokens`, `outputTokens`, `cachedTokens`, `reasoningTokens`, `totalTokens`) for Camp's audit log and usage analytics.
   - Handle client disconnects (`CLIENT_DISCONNECTED` / `499`) and abort upstream requests via `AbortSignal`.
4. **Error classification**:
   - Throw `ProxyError(code, status, message)` for local validation/config errors.
   - Preserve upstream HTTP status codes and surface actionable error codes (`UPSTREAM_REJECTED`, `UPSTREAM_RATE_LIMITED`, `UPSTREAM_UNAVAILABLE`, etc.) without masking auth vs. parameter errors.

---

## 5. Verification Checklist (Before Merging)

All tests must be **100% isolated** (temporary `home`, `directory`, `env`, `port: 0`, mocked upstream HTTP server — never touch the developer's real home directory or call live upstream inference):

1. **Unit & contract tests**:
   - Account CRUD, default account selection, duplicate key rejection, and retired ID non-reuse (`test/providerAccounts.test.mjs`).
   - Model catalog normalization: verify `max_context_window_tokens`, `max_output_tokens`, `supported_endpoints`, and `supports` fields for every model.
   - Protocol tests: streaming + non-streaming + tool calls + usage accounting across `/chat/completions`, `/responses`, and `/v1/messages` (`test/responsesChat.test.mjs`, `test/messagesChat.test.mjs`).
   - Claude Desktop compatibility: verify non-`claude-*` models use mapped Anthropic slots on both scoped and unified routes, reject models lacking `/v1/messages`, and never leak non-`claude-*` IDs into native `inferenceModels` (`test/messagesChat.test.mjs`).
   - Antigravity Tier 2 `/v1/models-catalog` output includes real `maxTokens` and `maxOutputTokens` (`test/antigravity.test.mjs`).
2. **Full matrix verification**:
   - Run `npm run build` and `node --test test/*.test.mjs`.
   - Run browser regression (`npm run test:browser` / `test/browser.mjs`) when Admin UI account/model views change.
   - Verify all 6 core clients (`codex`, `codex-cli`, `claude`, `vscode`, `antigravity-app`, `antigravity-cli`) for catalog visibility, onboarding, and routing in both unified and provider-scoped modes.
