#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { initialize, readGatewayKey, stateDirectory, createAudit, ProxyError } from './state.mjs';
import { assertM365Supported, loginMicrosoft } from './auth.mjs';
import { createProviders } from './providers.mjs';
import { startGateway } from './server.mjs';
import { clientKey, provisionVSCodeKey } from './clientIdentity.mjs';
import {
  antigravitySelection,
  configureCodex,
  configureClaude,
  exportClaude,
  fetchCompleteCatalog,
  installService,
  syncClientModelCatalogs,
} from './clients.mjs';
import { notifyClientRestartRequired, restartClientApp } from './clientApps.mjs';
import { createCatalogSyncCoordinator } from './clientSync.mjs';
import { supportsClaudeMessages, supportsCodexResponses } from './capabilities.mjs';
import { PROVIDER_IDS, providerDefinition } from './providerRegistry.mjs';
import { antigravityControl, launchAntigravity } from './antigravity.mjs';

const separator = process.argv[2] === 'antigravity' ? process.argv.indexOf('--', 2) : -1;
const { values, positionals } = parseArgs({
  args: process.argv.slice(2, separator < 0 ? undefined : separator),
  allowPositionals: true,
  options: { client: { type: 'string' }, confirm: { type: 'boolean' }, port: { type: 'string', default: '18189' },
    provider: { type: 'string' }, model: { type: 'string' },
    wire: { type: 'string', default: 'responses' }, account: { type: 'string' } },
});
const command = positionals[0] || 'help';
const port = Number(values.port);
const provider = values.provider ?? (command === 'antigravity' ? 'unified' : 'github');

async function main() {
  if (command === 'help') {
    console.log(`Usage: rockfox-ms-llm-gateway <command> [options]

Commands:
  init                 Create private local state (no upstream tokens are saved)
  login-github         Sign in to one explicit GitHub Provider host
  login-m365           Explicit Microsoft Native Broker sign-in (Windows only)
  serve                Run the loopback-only gateway
  models               Query the selected provider through the gateway
  smoke                Run a small nonstreaming request (--model required)
  antigravity          Launch Gemini via unified Gateway by default; --provider ID --account ACCOUNT to scope
  rotate-antigravity   Replace the local TLS identity and revoke all Antigravity grants (--confirm)
  configure-codex      Back up Codex config and add/select a local provider
  configure-claude     Add/select a separate local Claude third-party profile
  export-claude        Write a private Claude Desktop gateway configuration
  install-service      Write a macOS LaunchAgent (does not load it)

Options:
  --port 18189         Local port
  --client app|cli     Antigravity App (macOS) or agy (pass agy arguments after --)
  --provider github    ${PROVIDER_IDS.join(', ')}, github legacy alias, or unified
  --model MODEL        Exact live model ID for smoke/configure-codex; optional Gemini pin for antigravity
  --wire responses     responses, messages, or chat (smoke)
  --account ACCOUNT    Exact Provider account login or local M365 binding ID

State: COPILOT_PROXY_HOME or ${stateDirectory()}
Admin console: open http://127.0.0.1:<port>/admin while serve is running
GitHub authentication: existing gh keychain login; injected tokens are ignored.`);
    return;
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ProxyError('INVALID_PORT', 400);
  if (!['github', 'unified', ...PROVIDER_IDS].includes(provider)) {
    throw new ProxyError('INVALID_PROVIDER', 400);
  }
  const url = `http://127.0.0.1:${port}`;
  if (command === 'rotate-antigravity') {
    if (!values.confirm) throw new ProxyError('ROTATION_CONFIRMATION_REQUIRED', 409);
    await antigravityControl({ url, key: await readGatewayKey() }, 'rotate', { confirm: true });
    console.log('Antigravity credentials rotated. Relaunch connected clients to use the new credentials.');
    return;
  }
  if (command === 'antigravity') {
    antigravitySelection({ provider, account: values.account, model: values.model ?? null });
    if (positionals.length !== 1) throw new ProxyError('UNEXPECTED_ARGUMENT', 400, 'Pass agy options after --.');
    const key = await readGatewayKey();
    return launchAntigravity({ url, key, provider, account: values.account, model: values.model,
      expectedSnapshot: process.env.ROCKFOX_AGY_SNAPSHOT },
      values.client, separator < 0 ? [] : process.argv.slice(separator + 1));
  }
  const state = await initialize();
  const audit = await createAudit(state.directory);
  const base = provider === 'unified'
    ? ''
    : values.account
      ? provider === 'github'
        ? `/github/accounts/${encodeURIComponent(values.account)}`
        : `/providers/${provider}/accounts/${encodeURIComponent(values.account)}`
      : isCanonicalGitHubProvider(provider)
        ? `/providers/${provider}`
        : `/${provider}`;
  const client = async (path, body) => {
    const response = await fetch(`${url}${path}`, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(120_000),
      headers: {
        Authorization: `Bearer ${state.key}`,
        'Content-Type': 'application/json',
        ...(values.account ? { 'X-Rockfox-GitHub-Account': values.account } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) throw new ProxyError(`GATEWAY_HTTP_${response.status}`, response.status);
    return response.json();
  };
  if (command === 'init') console.log(`Initialized private state: ${state.directory}`);
  else if (command === 'serve') {
    await provisionVSCodeKey(state);
    const providers = createProviders(state.directory);
    const gateway = await startGateway({
      key: state.key, providers, audit, port, directory: state.directory,
    });
    const fetchLocalCatalog = (targetProvider, targetAccount) => fetchCompleteCatalog({
      url: gateway.url,
      key: state.key,
      provider: targetProvider,
      account: targetAccount || null,
      source: 'admin',
      timeoutMs: 30_000,
    });
    const coordinator = createCatalogSyncCoordinator({
      runSync: effectiveKeys => syncClientModelCatalogs({
        url: gateway.url,
        changedKeys: effectiveKeys,
        beforeCodexSync: gateway.beforeCodexSync,
        getCatalog: fetchLocalCatalog,
      }),
      onUpdated: async result => {
        await audit({
          action: 'client-sync',
          outcome: 'success',
          phase: 'complete',
          status: 200,
          requestSource: 'admin',
          clients: result.updatedClients,
          restartRequired: result.restartRequired,
        });
        const restartTargets = result.results
          .filter(item => item.updated && item.restartRequired)
          .map(item => item.client);
        if (restartTargets.length) {
          void notifyClientRestartRequired(restartTargets).catch(() => {});
        }
      },
      onSkipped: async skipped => {
        for (const item of skipped) {
          for (const detail of item.skippedTargets || [item]) {
            await audit({ action: 'client-sync', outcome: 'skipped', phase: 'catalog',
              code: detail.reason, status: 200, requestSource: 'admin', clients: [item.client], target: detail.target });
          }
        }
      },
      onFailed: async failures => {
        for (const item of failures) {
          await audit({ action: 'client-sync', outcome: 'failure', phase: 'sync',
            code: item.reason, status: 500, requestSource: 'admin', clients: [item.client] });
        }
      },
    });
    providers.setCatalogChangeListener(({ changedKeys }) => {
      coordinator.enqueue(changedKeys);
    });
    providers.startCatalogRefresh?.();
    console.log(`Copilot gateway listening on ${gateway.url}`);
    console.log(`Admin console: ${gateway.url}/admin`);
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      providers.close();
      await gateway.close();
    };
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, () => { stop().catch(() => { process.stderr.write('SHUTDOWN_FAILED\n'); process.exitCode = 1; }); });
    }
  } else if (command === 'login-m365') {
    const started = Date.now();
    try {
      await loginMicrosoft(state.directory, AbortSignal.timeout(120_000));
      await audit({ action: 'login-m365', outcome: 'success', phase: 'account-saved', durationMs: Date.now() - started });
      console.log('Microsoft account connected. Tokens remain in the broker and process memory.');
    } catch (error) {
      await audit({ action: 'login-m365', outcome: 'failure', phase: 'broker',
        code: error instanceof ProxyError ? error.code : 'M365_AUTH_FAILED', durationMs: Date.now() - started });
      throw error;
    }
  } else if (command === 'login-github') {
    if (!isCanonicalGitHubProvider(provider)) throw new ProxyError('GITHUB_PROVIDER_REQUIRED', 400);
    const providers = createProviders(state.directory);
    let lastCode = null;
    try {
      let flow = await providers.startProviderLogin(provider, AbortSignal.timeout(20_000));
      let notifiedCopied = false;
      while (['starting', 'waiting'].includes(flow.status)) {
        if (flow.code && flow.code !== lastCode) {
          lastCode = flow.code;
          notifiedCopied = flow.codeCopied === true;
          console.log(`Open ${flow.verificationUrl}`);
          console.log(`One-time code: ${flow.code}${flow.codeCopied ? ' (copied to clipboard)' : ''}`);
        } else if (flow.code && flow.codeCopied && !notifiedCopied) {
          notifiedCopied = true;
          console.log('One-time code copied to clipboard.');
        }
        await new Promise(resolve => setTimeout(resolve, 500));
        flow = providers.providerLoginStatus(provider);
      }
      if (flow.status !== 'complete') throw new ProxyError(flow.error || 'GITHUB_LOGIN_FAILED', 401);
      console.log(`GitHub Provider connected: ${provider}`);
      if (flow.addedAccounts.length) console.log(`Accounts: ${flow.addedAccounts.join(', ')}`);
    } finally {
      providers.close();
    }
  } else if (command === 'models') {
    const result = await client(`${base}/v1/models`);
    console.log(JSON.stringify(result, null, 2));
  } else if (command === 'smoke') {
    if (!values.model) throw new ProxyError('MODEL_REQUIRED', 400);
    const wire = values.wire;
    if (!['responses', 'messages', 'chat'].includes(wire)) throw new ProxyError('INVALID_WIRE', 400);
    const body = wire === 'responses'
      ? { model: values.model, input: 'Reply with OK.', max_output_tokens: 32, stream: false }
      : { model: values.model, messages: [{ role: 'user', content: 'Reply with OK.' }],
        max_tokens: 32, stream: false };
    const path = wire === 'messages' ? 'messages' : wire === 'chat' ? 'chat/completions' : 'responses';
    const result = await client(`${base}/v1/${path}`, body);
    const text = wire === 'responses'
      ? result.output?.flatMap(item => item.content || []).filter(item => item.type === 'output_text').map(item => item.text).join('')
      : wire === 'messages' ? result.content?.filter(item => item.type === 'text').map(item => item.text).join('')
        : result.choices?.[0]?.message?.content;
    if (!text?.trim()) throw new ProxyError('SMOKE_NO_TEXT');
    console.log(JSON.stringify({ outcome: 'success', provider, model: values.model, wire }));
  } else if (command === 'configure-codex') {
    const catalog = await fetchCompleteCatalog({
      url, key: state.key, provider, account: values.account || null, source: null, timeoutMs: 120_000,
    });
    if (!catalog.complete) {
      throw new ProxyError('INCOMPLETE_MODEL_CATALOG', 503, `Catalog is incomplete (${catalog.reason}); existing client files were not modified.`);
    }
    const responsesModels = catalog.models.filter(item =>
      (!item.isDefaultAlias || provider !== 'unified')
      && supportsCodexResponses(item));
    const chosen = values.model
      ? responsesModels.find(item => item.id === values.model)
      : responsesModels[0];
    if (!chosen) {
      throw new ProxyError(values.model ? 'LIVE_RESPONSES_MODEL_REQUIRED' : 'MODEL_REQUIRED', 400);
    }
    const codexResult = await configureCodex({
      ...state, key: clientKey(state.key, 'codex'), url, provider, model: chosen.id, catalog: catalog.models,
      githubAccount: provider === 'github' ? values.account : undefined,
      providerAccount: provider !== 'github' ? values.account : undefined,
    });
    const restart = await restartClientApp('codex');
    console.log(JSON.stringify({ ...codexResult, restarted: Boolean(restart.restarted) }));
  } else if (command === 'export-claude') {
    if (provider === 'm365') assertM365Supported();
    const catalog = await fetchCompleteCatalog({
      url, key: state.key, provider, account: values.account || null, source: null, timeoutMs: 120_000,
    });
    if (!catalog.complete) {
      throw new ProxyError('INCOMPLETE_MODEL_CATALOG', 503, `Catalog is incomplete (${catalog.reason}); export aborted.`);
    }
    const hasClaude = catalog.models.some(item =>
      (!item.isDefaultAlias || provider !== 'unified')
      && supportsClaudeMessages(item));
    if (!hasClaude) throw new ProxyError('LIVE_CLAUDE_MESSAGES_MODEL_REQUIRED', 400);
    console.log(JSON.stringify(await exportClaude({
      ...state, key: clientKey(state.key, 'claude'), url, provider,
      githubAccount: provider === 'github' ? values.account : undefined,
      providerAccount: provider !== 'github' ? values.account : undefined,
    })));
  } else if (command === 'configure-claude') {
    if (provider === 'm365') assertM365Supported();
    const catalog = await fetchCompleteCatalog({
      url, key: state.key, provider, account: values.account || null, source: null, timeoutMs: 120_000,
    });
    if (!catalog.complete) {
      throw new ProxyError('INCOMPLETE_MODEL_CATALOG', 503, `Catalog is incomplete (${catalog.reason}); existing client files were not modified.`);
    }
    const hasClaude = catalog.models.some(item =>
      (!item.isDefaultAlias || provider !== 'unified')
      && supportsClaudeMessages(item));
    if (!hasClaude) throw new ProxyError('LIVE_CLAUDE_MESSAGES_MODEL_REQUIRED', 400);
    const claudeResult = await configureClaude({
      ...state, key: clientKey(state.key, 'claude'), url, provider,
      githubAccount: provider === 'github' ? values.account : undefined,
      providerAccount: provider !== 'github' ? values.account : undefined,
    });
    const restart = await restartClientApp('claude');
    console.log(JSON.stringify({ ...claudeResult, restarted: Boolean(restart.restarted) }));
  } else if (command === 'install-service') {
    console.log(JSON.stringify(await installService({ ...state, port })));
  } else throw new ProxyError('UNKNOWN_COMMAND', 400);
}

main().catch(error => {
  process.stderr.write(`${error instanceof ProxyError ? error.message : 'COMMAND_FAILED'}\n`);
  process.exitCode = 1;
});

function isCanonicalGitHubProvider(value) {
  return PROVIDER_IDS.includes(value) && providerDefinition(value).kind === 'github';
}
