#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { initialize, stateDirectory, createAudit, ProxyError } from './state.mjs';
import { assertM365Supported, loginMicrosoft } from './auth.mjs';
import { createProviders } from './providers.mjs';
import { startGateway } from './server.mjs';
import { configureCodex, configureClaude, exportClaude, installService } from './clients.mjs';
import { PROVIDER_IDS, providerDefinition } from './providerRegistry.mjs';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { port: { type: 'string', default: '18189' },
    provider: { type: 'string', default: 'github' }, model: { type: 'string' },
    wire: { type: 'string', default: 'responses' }, account: { type: 'string' } },
});
const command = positionals[0] || 'help';
const port = Number(values.port);
const provider = values.provider;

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
  configure-codex      Back up Codex config and add/select a local provider
  configure-claude     Add/select a separate local Claude third-party profile
  export-claude        Write a private Claude Desktop gateway configuration
  install-service      Write a macOS LaunchAgent (does not load it)

Options:
  --port 18189         Local port
  --provider github    ${PROVIDER_IDS.join(', ')}, github legacy alias, or unified
  --model MODEL        Exact live model ID for smoke/configure-codex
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
  const state = await initialize();
  const audit = await createAudit(state.directory);
  const url = `http://127.0.0.1:${port}`;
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
    const providers = createProviders(state.directory);
    const gateway = await startGateway({
      key: state.key, providers, audit, port, directory: state.directory,
    });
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
      while (['starting', 'waiting'].includes(flow.status)) {
        if (flow.code && flow.code !== lastCode) {
          lastCode = flow.code;
          console.log(`Open ${flow.verificationUrl}`);
          console.log(`One-time code: ${flow.code}`);
        }
        await new Promise(resolve => setTimeout(resolve, 1000));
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
    if (!values.model) throw new ProxyError('MODEL_REQUIRED', 400);
    const catalog = await client(`${base}/v1/models`);
    const model = catalog.data.find(item => item.id === values.model);
    if (!model || !model.supported_endpoints?.includes('/responses')) {
      throw new ProxyError('LIVE_RESPONSES_MODEL_REQUIRED', 400);
    }
    console.log(JSON.stringify(await configureCodex({
      ...state, url, provider, model: values.model,
      githubAccount: provider === 'github' ? values.account : undefined,
      providerAccount: provider !== 'github' ? values.account : undefined,
    })));
  } else if (command === 'export-claude') {
    if (provider === 'm365') assertM365Supported();
    console.log(JSON.stringify(await exportClaude({
      ...state, url, provider,
      githubAccount: provider === 'github' ? values.account : undefined,
      providerAccount: provider !== 'github' ? values.account : undefined,
    })));
  } else if (command === 'configure-claude') {
    if (provider === 'm365') assertM365Supported();
    console.log(JSON.stringify(await configureClaude({
      ...state, url, provider,
      githubAccount: provider === 'github' ? values.account : undefined,
      providerAccount: provider !== 'github' ? values.account : undefined,
    })));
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
