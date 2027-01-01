import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { startGateway } from '../server.mjs';
import { clientKey } from '../clientIdentity.mjs';
import { createLoopbackCertificate } from '../antigravity.mjs';

const LOCAL_KEY = 'A'.repeat(43);

function rawHttp(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function createFixture(t, {
  send,
  models,
  maximumConcurrent = 4,
  validating = false,
  directory: suppliedDirectory,
} = {}) {
  const directory = suppliedDirectory || await mkdtemp(join(tmpdir(), 'camp-remote-gw-'));
  const home = await mkdtemp(join(tmpdir(), 'camp-remote-home-'));
  if (!suppliedDirectory) {
    t.after(() => rm(directory, { recursive: true, force: true }));
  }
  t.after(() => rm(home, { recursive: true, force: true }));

  const records = [];
  const calls = [];
  const catalogByAccount = models || {
    'github-personal:secret-alice': [
      {
        id: 'gpt-5-raw',
        display_name: 'GPT-5 Raw',
        object: 'model',
        type: 'model',
        owned_by: 'github-personal',
        supported_endpoints: ['/responses', '/chat/completions'],
        capabilities: {
          type: 'chat',
          limits: { max_context_window_tokens: 200000, max_output_tokens: 16384 },
          supports: { streaming: true, tool_calls: true },
        },
      },
      {
        id: 'claude-raw',
        display_name: 'Claude Raw',
        object: 'model',
        type: 'model',
        owned_by: 'github-personal',
        supported_endpoints: ['/v1/messages'],
        capabilities: {
          type: 'chat',
          limits: { max_context_window_tokens: 200000, max_output_tokens: 8192 },
          supports: { streaming: true, tool_calls: true },
        },
      },
    ],
  };

  const providers = {
    providerIds: () => ['github-personal'],
    providerDefinitions: () => [{ id: 'github-personal', kind: 'github', name: 'GitHub Personal', shortName: 'GitHub' }],
    isSupported: id => id === 'github-personal',
    providerAccountList: async () => ({
      providerId: 'github-personal',
      name: 'GitHub Personal',
      shortName: 'GitHub',
      defaultAccount: 'secret-alice',
      accounts: [{ login: 'secret-alice', label: 'Alice', state: 'success' }],
    }),
    models: async (provider, _signal, account) => {
      const list = catalogByAccount[`${provider}:${account}`];
      if (!list) throw new Error('Account not found');
      return list;
    },
    send: send || (async (provider, endpoint, body, _signal, headers) => {
      calls.push({ provider, endpoint, body, headers });
      if (endpoint.startsWith('/chat/completions')) {
        return Response.json({
          id: 'chatcmpl-1',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok-chat' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        });
      }
      if (endpoint.startsWith('/responses')) {
        return Response.json({
          id: 'resp-1',
          object: 'response',
          status: 'completed',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok-resp' }] }],
          usage: { input_tokens: 12, output_tokens: 6, total_tokens: 18 },
        });
      }
      if (endpoint.startsWith('/v1/messages')) {
        return Response.json({
          id: 'msg-1',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'ok-msg' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 8, output_tokens: 4 },
        });
      }
      return Response.json({ error: 'unsupported' }, { status: 400 });
    }),
    close: async () => {},
  };

  const gateway = await startGateway({
    key: LOCAL_KEY,
    providers,
    audit: async rec => records.push(rec),
    port: 0,
    directory,
    home,
    platform: 'darwin',
    env: {},
    maximumConcurrent,
    validating,
  });
  t.after(() => gateway.close());

  const landing = await fetch(`${gateway.url}/admin`);
  const cookie = landing.headers.get('set-cookie')?.split(';', 1)[0] || '';
  const adminFetch = (path, options = {}) => fetch(`${gateway.url}${path}`, {
    ...options,
    headers: {
      Cookie: cookie,
      Origin: gateway.url,
      'Content-Type': 'application/json',
      ...options.headers,
    },
  });

  return { gateway, directory, home, records, calls, adminFetch };
}

test('RG0 & RG1.1: remote access is disabled by default, gated during candidate validation, and enforces strict allowlist', async t => {
  const f = await createFixture(t);
  const initial = await f.gateway.invoke('remote.status');
  assert.equal(initial.enabled, false);
  assert.equal(initial.mode, 'local');
  assert.equal(initial.listening, false);

  // Enabling remote access without switching mode away from 'local' must fail explicitly rather than silently succeeding.
  await assert.rejects(
    f.gateway.invoke('remote.config.set', {
      enabled: true,
      publicUrl: 'https://camp.example.com',
      confirm: true,
    }),
    { code: 'INVALID_REMOTE_CONFIG', status: 400 },
  );
  await assert.rejects(
    f.gateway.invoke('remote.config.set', {
      enabled: true,
      mode: 'local',
      publicUrl: 'https://camp.example.com',
      confirm: true,
    }),
    { code: 'INVALID_REMOTE_CONFIG', status: 400 },
  );

  const configured = await f.gateway.invoke('remote.config.set', {
    enabled: true,
    mode: 'public',
    listenHost: '127.0.0.1',
    listenPort: 0,
    publicUrl: 'https://camp.example.com',
    publishedModels: [
      { publicId: 'public-gpt', provider: 'github-personal', account: 'secret-alice', modelId: 'gpt-5-raw' },
      { publicId: 'public-claude', provider: 'github-personal', account: 'secret-alice', modelId: 'claude-raw' },
    ],
    confirm: true,
  });
  assert.equal(configured.enabled, true);
  assert.equal(configured.listening, true);
  assert.match(configured.listenUrl, /^http:\/\/127\.0\.0\.1:\d+$/);

  const created = await f.gateway.invoke('remote.keys.create', { name: 'office-laptop', confirm: true });
  const remoteUrl = configured.listenUrl;
  const auth = { Authorization: `Bearer ${created.apiKey}` };

  // Strict allowlist: admin, keys, internal, health, and scoped provider paths must be rejected.
  for (const blocked of ['/admin', '/admin/api/state', '/keys/', '/internal/antigravity/rotate', '/health',
    '/providers/github-personal/v1/models', '/github/v1/models']) {
    const res = await fetch(`${remoteUrl}${blocked}`, { headers: auth });
    assert.equal(res.status, 404, `Expected 404 for ${blocked}`);
  }

  // Reject browser Origin header and untrusted Host header.
  const badOrigin = await fetch(`${remoteUrl}/v1/models`, {
    headers: { ...auth, Origin: 'https://evil.example' },
  });
  assert.equal(badOrigin.status, 403);

  const badHost = await rawHttp(`${remoteUrl}/v1/models`, {
    headers: { ...auth, Host: 'evil.example' },
  });
  assert.equal(badHost.status, 403);

  // Accept reverse-proxy Host matching configured publicUrl.
  const proxyHost = await rawHttp(`${remoteUrl}/v1/models`, {
    headers: { ...auth, Host: 'camp.example.com' },
  });
  assert.equal(proxyHost.status, 200);

  // Reject local proxy.key and local clientKey on remote endpoint.
  assert.equal((await fetch(`${remoteUrl}/v1/models`, { headers: { Authorization: `Bearer ${LOCAL_KEY}` } })).status, 401);
  assert.equal((await fetch(`${remoteUrl}/v1/models`, {
    headers: { Authorization: `Bearer ${clientKey(LOCAL_KEY, 'codex')}` },
  })).status, 401);

  // Candidate validation gating: restarting with validating: true must not start remote listener until activated.
  await f.gateway.close();
  const candidate = await createFixture(t, { directory: f.directory, validating: true });
  assert.equal(candidate.gateway.remoteStatus().listening, false);
  candidate.gateway.finishValidation(() => {});
  // Wait briefly for async remoteListener.sync() after activation.
  for (let i = 0; i < 20 && !candidate.gateway.remoteStatus().listening; i++) {
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(candidate.gateway.remoteStatus().listening, true);

  // Closing immediately after finishValidation() must serialize with sync() and never leak a listener.
  await candidate.gateway.close();
  const raceCandidate = await createFixture(t, { directory: f.directory, validating: true });
  raceCandidate.gateway.finishValidation(() => {});
  await raceCandidate.gateway.close();
  assert.equal(raceCandidate.gateway.remoteStatus().listening, false);
});

test('RG1.2: plaintext keys are only issued via local control channel, never via HTTP Portal, and never persisted or logged', async t => {
  const f = await createFixture(t);
  await f.gateway.invoke('remote.config.set', {
    enabled: true,
    mode: 'lan',
    listenHost: '127.0.0.1',
    listenPort: 0,
    publicUrl: 'https://192.168.1.50:18443',
    publishedModels: [
      { publicId: 'public-gpt', provider: 'github-personal', account: 'secret-alice', modelId: 'gpt-5-raw' },
    ],
    confirm: true,
  });

  // HTTP Portal must refuse to create or rotate remote keys (403 REMOTE_KEY_LOCAL_CONTROL_ONLY).
  const portalCreate = await f.adminFetch('/admin/api/remote/keys', {
    method: 'POST',
    body: JSON.stringify({ name: 'web-attempt', confirm: true }),
  });
  assert.equal(portalCreate.status, 403);
  assert.equal((await portalCreate.json()).error.code, 'REMOTE_KEY_LOCAL_CONTROL_ONLY');

  // Local control channel issues plaintext key once.
  const issued = await f.gateway.invoke('remote.keys.create', { name: 'cli-device', confirm: true });
  assert.match(issued.apiKey, /^rk_[A-Za-z0-9_-]{43}$/);
  assert.equal(issued.endpoint.baseUrl, 'https://192.168.1.50:18443/v1');

  const portalRotate = await f.adminFetch(`/admin/api/remote/keys/${issued.key.id}/rotate`, {
    method: 'POST',
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(portalRotate.status, 403);
  assert.equal((await portalRotate.json()).error.code, 'REMOTE_KEY_LOCAL_CONTROL_ONLY');

  // Neither persisted state file nor Portal responses contain the plaintext key.
  const rawState = await readFile(join(f.directory, 'remote-access.json'), 'utf8');
  assert(!rawState.includes(issued.apiKey));
  const stateResp = await (await f.adminFetch('/admin/api/state')).text();
  assert(!stateResp.includes(issued.apiKey));
  const keysResp = await (await f.adminFetch('/admin/api/remote/keys')).text();
  assert(!keysResp.includes(issued.apiKey));
});

test('RG1.3 & RG1.4: public catalog hides internal accounts, routes all 3 wires, enforces quotas across rotation/restart, protects local capacity, and revoke aborts in-flight stream', async t => {
  let releaseSlow;
  const slowStarted = new Promise(resolve => { releaseSlow = resolve; });
  let finishSlow;
  const slowGate = new Promise(resolve => { finishSlow = resolve; });
  let slowMode = false;

  const f = await createFixture(t, {
    maximumConcurrent: 2,
    send: async (provider, endpoint, body, signal, headers) => {
      if (slowMode && body.model === 'gpt-5-raw' && body.stream === true) {
        releaseSlow();
        const stream = new ReadableStream({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
            await new Promise(resolve => {
              signal.addEventListener('abort', resolve, { once: true });
              slowGate.then(resolve);
            });
            if (signal.aborted) {
              try { controller.error(new Error('aborted')); } catch {}
            } else {
              controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
              controller.close();
            }
          },
        });
        return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
      }
      if (endpoint.startsWith('/chat/completions')) {
        return Response.json({
          id: 'c1', choices: [{ index: 0, message: { role: 'assistant', content: 'chat-ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        });
      }
      if (endpoint.startsWith('/responses')) {
        return Response.json({
          id: 'r1', status: 'completed', output: [],
          usage: { input_tokens: 12, output_tokens: 6, total_tokens: 18 },
        });
      }
      if (endpoint.startsWith('/v1/messages')) {
        return Response.json({
          id: 'm1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'msg-ok' }],
          usage: { input_tokens: 8, output_tokens: 4 },
        });
      }
      return Response.json({}, { status: 400 });
    },
  });

  const cfg = await f.gateway.invoke('remote.config.set', {
    enabled: true,
    mode: 'public',
    listenHost: '127.0.0.1',
    listenPort: 0,
    publicUrl: 'https://camp.example.com',
    publishedModels: [
      { publicId: 'public-gpt', provider: 'github-personal', account: 'secret-alice', modelId: 'gpt-5-raw' },
      { publicId: 'public-claude', provider: 'github-personal', account: 'secret-alice', modelId: 'claude-raw' },
    ],
    confirm: true,
  });
  const remoteUrl = cfg.listenUrl;

  const keyA = await f.gateway.invoke('remote.keys.create', {
    name: 'client-a',
    allowedModels: ['public-gpt', 'public-claude'],
    dailyLimit: 3,
    confirm: true,
  });
  const headersA = {
    Authorization: `Bearer ${keyA.apiKey}`,
    'Content-Type': 'application/json',
    // Spoofed internal headers must be ignored.
    'X-Rockfox-Source': 'admin',
    'X-Rockfox-Provider-Account': 'other-account',
  };

  // Catalog hides internal account names and supports pagination + single lookup.
  const page1 = await (await fetch(`${remoteUrl}/v1/models?limit=1`, { headers: headersA })).json();
  assert.equal(page1.data.length, 1);
  assert.equal(page1.has_more, true);
  assert(!JSON.stringify(page1).includes('secret-alice'));
  assert(!JSON.stringify(page1).includes('github-personal'));
  const page2 = await (await fetch(`${remoteUrl}/v1/models?limit=1&after_id=${page1.last_id}`, { headers: headersA })).json();
  assert.equal(page2.data.length, 1);
  assert.equal(page2.has_more, false);
  const single = await fetch(`${remoteUrl}/v1/models/public-gpt`, { headers: headersA });
  assert.equal(single.status, 200);
  const unknown = await fetch(`${remoteUrl}/v1/models/gpt-5-raw`, { headers: headersA });
  assert.equal(unknown.status, 404);

  // All 3 native wires succeed and consume daily quota (3/3).
  assert.equal((await fetch(`${remoteUrl}/v1/chat/completions`, {
    method: 'POST', headers: headersA, body: JSON.stringify({ model: 'public-gpt', messages: [{ role: 'user', content: 'hi' }] }),
  })).status, 200);
  assert.equal((await fetch(`${remoteUrl}/v1/responses`, {
    method: 'POST', headers: headersA, body: JSON.stringify({ model: 'public-gpt', input: 'hi' }),
  })).status, 200);
  assert.equal((await fetch(`${remoteUrl}/v1/messages`, {
    method: 'POST', headers: headersA, body: JSON.stringify({ model: 'public-claude', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
  })).status, 200);

  // 4th request exceeds dailyLimit (429 REMOTE_QUOTA_EXCEEDED).
  const overQuota = await fetch(`${remoteUrl}/v1/responses`, {
    method: 'POST', headers: headersA, body: JSON.stringify({ model: 'public-gpt', input: 'hi' }),
  });
  assert.equal(overQuota.status, 429);
  assert.equal((await overQuota.json()).error.code, 'REMOTE_QUOTA_EXCEEDED');

  // Rotating key invalidates old key immediately AND does not reset periodic quota.
  const rotated = await f.gateway.invoke('remote.keys.rotate', { keyId: keyA.key.id, confirm: true });
  assert.equal((await fetch(`${remoteUrl}/v1/models`, { headers: headersA })).status, 401);
  const stillOverQuota = await fetch(`${remoteUrl}/v1/responses`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rotated.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'public-gpt', input: 'hi' }),
  });
  assert.equal(stillOverQuota.status, 429);
  assert.equal((await stillOverQuota.json()).error.code, 'REMOTE_QUOTA_EXCEEDED');

  // Trigger one more quota rejection (3 total 429s) and verify healthAnalysis does NOT misclassify it as upstream rate limiting.
  const thirdOverQuota = await fetch(`${remoteUrl}/v1/responses`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rotated.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'public-gpt', input: 'hi' }),
  });
  assert.equal(thirdOverQuota.status, 429);

  // Audit & usage isolation: remote calls (3 succeeded + 3 quota-rejected = 6) do not pollute local client metrics or upstream health.
  const state = await f.gateway.invoke('overview');
  assert.equal(state.metrics.totalRequests, 0);
  assert.equal(state.metrics.remoteRequests, 6);
  assert.equal(state.metrics.remoteSuccessfulRequests, 3);
  assert.equal(state.metrics.remoteFailedRequests, 3);
  assert.equal(
    state.health.findings.some(item => ['rate_limited', 'auth_failed'].includes(item.category)),
    false,
    'Remote quota/key rejections must not be misclassified as upstream provider rate_limited or auth_failed',
  );
  const usage = await f.gateway.invoke('usage.summary', { range: '24h' });
  assert.equal(usage.remoteRequests, 6);
  assert.equal(usage.clientRequests, 0);
  assert.equal(usage.byRemoteKey.length, 1);
  assert.equal(usage.byRemoteKey[0].keyId, keyA.key.id);
  assert.equal(usage.byRemoteKey[0].requests, 6);
  assert.equal(usage.byRemoteKey[0].successfulRequests, 3);
  assert.equal(usage.byRemoteKey[0].failedRequests, 3);

  // Per-key rate limit returns 429 REMOTE_RATE_LIMITED.
  const keyRate = await f.gateway.invoke('remote.keys.create', {
    name: 'rate-limited',
    rateLimitPerMinute: 1,
    confirm: true,
  });
  assert.equal((await fetch(`${remoteUrl}/v1/models`, {
    headers: { Authorization: `Bearer ${keyRate.apiKey}` },
  })).status, 200);
  const rateBlocked = await fetch(`${remoteUrl}/v1/models`, {
    headers: { Authorization: `Bearer ${keyRate.apiKey}` },
  });
  assert.equal(rateBlocked.status, 429);
  assert.equal((await rateBlocked.json()).error.code, 'REMOTE_RATE_LIMITED');

  // Local capacity protection & revoke aborts in-flight stream.
  // maximumConcurrent = 2 => remote global cap is 1 (reserving 1 for local).
  const keyB = await f.gateway.invoke('remote.keys.create', { name: 'stream-client', confirm: true });
  slowMode = true;
  const inflightPromise = fetch(`${remoteUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${keyB.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'public-gpt', stream: true, messages: [{ role: 'user', content: 'stream' }] }),
  });
  await slowStarted;

  // Second concurrent remote request hits REMOTE_GATEWAY_BUSY, while local request still succeeds!
  const remoteBusy = await fetch(`${remoteUrl}/v1/models`, {
    headers: { Authorization: `Bearer ${keyB.apiKey}` },
  });
  assert.equal(remoteBusy.status, 429);
  assert.equal((await remoteBusy.json()).error.code, 'REMOTE_GATEWAY_BUSY');

  const localOk = await fetch(`${f.gateway.url}/health`, { headers: { Authorization: `Bearer ${LOCAL_KEY}` } });
  assert.equal(localOk.status, 200);

  // Revoking keyB aborts the in-flight stream and blocks new requests.
  await f.gateway.invoke('remote.keys.revoke', { keyId: keyB.key.id, confirm: true });
  const inflightRes = await inflightPromise;
  await assert.rejects(inflightRes.text());
  finishSlow();

  assert.equal((await fetch(`${remoteUrl}/v1/models`, {
    headers: { Authorization: `Bearer ${keyB.apiKey}` },
  })).status, 401);

  // Restarting gateway preserves both revoked keys and periodic quotas.
  await f.gateway.close();
  const restarted = await createFixture(t, { directory: f.directory });
  const restartedRemoteUrl = restarted.gateway.remoteStatus().listenUrl;
  assert(restartedRemoteUrl);
  assert.equal((await fetch(`${restartedRemoteUrl}/v1/models`, {
    headers: { Authorization: `Bearer ${keyB.apiKey}` },
  })).status, 401);
  const quotaAfterRestart = await fetch(`${restartedRemoteUrl}/v1/responses`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rotated.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'public-gpt', input: 'hi' }),
  });
  assert.equal(quotaAfterRestart.status, 429);
  assert.equal((await quotaAfterRestart.json()).error.code, 'REMOTE_QUOTA_EXCEEDED');
});

test('RG1.5: native HTTPS, invalid TLS failure isolation, and port conflict do not break local gateway', async t => {
  const f = await createFixture(t);

  // Invalid TLS path must fail closed for remote listener without breaking local gateway.
  const badTls = await f.gateway.invoke('remote.config.set', {
    enabled: true,
    mode: 'public',
    listenHost: '127.0.0.1',
    listenPort: 0,
    publicUrl: 'https://camp.example.com',
    tlsCertPath: join(f.directory, 'missing.crt'),
    tlsKeyPath: join(f.directory, 'missing.key'),
    confirm: true,
  });
  assert.equal(badTls.listening, false);
  assert.equal(badTls.error, 'REMOTE_TLS_ERROR');
  assert.equal((await fetch(`${f.gateway.url}/health`, { headers: { Authorization: `Bearer ${LOCAL_KEY}` } })).status, 200);

  // Port conflict must fail closed with REMOTE_PORT_BUSY without breaking local gateway.
  const blocker = createNetServer();
  await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve));
  t.after(() => blocker.close());
  const busyPort = blocker.address().port;

  const portBusy = await f.gateway.invoke('remote.config.set', {
    enabled: true,
    mode: 'public',
    listenHost: '127.0.0.1',
    listenPort: busyPort,
    publicUrl: 'https://camp.example.com',
    tlsCertPath: null,
    tlsKeyPath: null,
    confirm: true,
  });
  assert.equal(portBusy.listening, false);
  assert.equal(portBusy.error, 'REMOTE_PORT_BUSY');
  assert.equal((await fetch(`${f.gateway.url}/health`, { headers: { Authorization: `Bearer ${LOCAL_KEY}` } })).status, 200);

  // Valid native HTTPS certificate starts an HTTPS remote listener.
  const { cert, key } = await createLoopbackCertificate();
  const certPath = join(f.directory, 'remote.crt');
  const keyPath = join(f.directory, 'remote.key');
  await writeFile(certPath, cert);
  await writeFile(keyPath, key);

  const httpsCfg = await f.gateway.invoke('remote.config.set', {
    enabled: true,
    mode: 'lan',
    listenHost: '127.0.0.1',
    listenPort: 0,
    publicUrl: 'https://127.0.0.1:18443',
    tlsCertPath: certPath,
    tlsKeyPath: keyPath,
    confirm: true,
  });
  assert.equal(httpsCfg.listening, true);
  assert.equal(httpsCfg.protocol, 'https');
  assert.equal(httpsCfg.error, null);
  assert.match(httpsCfg.listenUrl, /^https:\/\/127\.0\.0\.1:\d+$/);
});
