import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clearUsageHistory,
  syncAndReadUsageHistory,
  updateUsageHistorySettings,
} from '../usageHistory.mjs';
import { analyzeRuntimeHealth } from '../healthAnalysis.mjs';
import { startGateway } from '../server.mjs';
import { createAudit } from '../state.mjs';

test('E2: usageHistory deduplicates across restarts/rotations, does not zero-fill gaps, and supports clear & settings', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rf-e2-history-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const now = Date.parse('2026-12-19T10:00:00Z');
  const records = [
    {
      id: 'req-1', timestamp: '2026-12-17T08:00:00Z', action: 'responses',
      outcome: 'success', usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
    },
    {
      id: 'req-2', timestamp: '2026-12-19T08:00:00Z', action: 'chat',
      outcome: 'success', usage: { inputTokens: 200, outputTokens: 100, totalTokens: 300 },
    },
    {
      id: 'req-3', timestamp: '2026-12-19T09:00:00Z', action: 'chat',
      outcome: 'failure', status: 429,
    },
  ];
  const first = await syncAndReadUsageHistory(dir, records, { days: 7, now });
  assert.equal(first.coveredDays, 2);
  assert.equal(first.uncoveredDays, 5);
  assert.equal(first.zeroFilled, false);
  assert.equal(first.totals.requests, 3);
  assert.equal(first.totals.totalTokens, 450);

  // Re-ingesting the same records (e.g. after restart/log rotation) must NOT double-count.
  const second = await syncAndReadUsageHistory(dir, records, { days: 7, now });
  assert.equal(second.totals.requests, 3);
  assert.equal(second.totals.totalTokens, 450);

  // Disabling stops new writes; clearing removes persisted records.
  const disabled = await updateUsageHistorySettings(dir, { enabled: false, retentionDays: 30 });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.retentionDays, 30);

  const cleared = await clearUsageHistory(dir);
  assert.equal(cleared.coveredDays, 0);
  assert.equal(cleared.totals.requests, 0);
});

test('E4: healthAnalysis suppresses low-sample noise, explains 429 bursts with evidence, and clears upon recovery', () => {
  const now = Date.parse('2026-12-19T10:00:00Z');
  const rec = (id, minAgo, outcome, status = 200, code = undefined) => ({
    id,
    timestamp: new Date(now - minAgo * 60_000).toISOString(),
    action: 'responses',
    provider: 'github-personal',
    providerAccount: 'alice',
    outcome,
    status,
    ...(code ? { code } : {}),
  });

  // Below minSamples (2 < 3) -> no false alarm.
  const lowSample = analyzeRuntimeHealth({
    records: [rec('r1', 10, 'failure', 429, 'UPSTREAM_HTTP_429'), rec('r2', 8, 'failure', 429, 'UPSTREAM_HTTP_429')],
    providers: [],
    now,
  });
  assert.equal(lowSample.status, 'insufficient_data');
  assert.equal(lowSample.findings.length, 0);

  // Active 429 burst (>= 3 samples) -> clear explainable finding with exact evidence ID.
  const burst = analyzeRuntimeHealth({
    records: [
      rec('r1', 12, 'success', 200),
      rec('r2', 9, 'failure', 429, 'UPSTREAM_HTTP_429'),
      rec('r3', 5, 'failure', 429, 'UPSTREAM_HTTP_429'),
    ],
    providers: [],
    now,
  });
  assert.equal(burst.status, 'attention');
  assert.equal(burst.findings.length, 1);
  assert.equal(burst.findings[0].category, 'rate_limited');
  assert.equal(burst.findings[0].evidence.latestRequestId, 'r3');

  // After 2 consecutive successes -> recovered, alarm clears automatically.
  const recovered = analyzeRuntimeHealth({
    records: [
      rec('r1', 12, 'failure', 429, 'UPSTREAM_HTTP_429'),
      rec('r2', 9, 'failure', 429, 'UPSTREAM_HTTP_429'),
      rec('r3', 3, 'success', 200),
      rec('r4', 1, 'success', 200),
    ],
    providers: [],
    now,
  });
  assert.equal(recovered.status, 'healthy');
  assert.equal(recovered.findings.length, 0);
});

test('E3: admin backup listing, sanitized restore preview, path-traversal guard, conflict detection, and safe restore', async t => {
  const root = await mkdtemp(join(tmpdir(), 'rf-e3-restore-'));
  const directory = join(root, 'state');
  const home = join(root, 'home');
  await mkdir(directory, { recursive: true });
  await mkdir(home, { recursive: true });
  const audit = await createAudit(directory);
  const secretKey = 'e3-secret-local-key-never-leak';

  const gateway = await startGateway({
    key: secretKey,
    directory,
    home,
    platform: 'darwin',
    port: 0,
    audit,
    providers: {
      isSupported: p => p === 'github',
      githubAccount: async a => a || 'alice',
      githubAccountList: async () => ({
        host: 'github.com',
        activeAccount: 'alice',
        defaultAccount: 'alice',
        accounts: [{ login: 'alice', active: true, state: 'success', isDefault: true }],
      }),
      models: async () => [
        { id: 'gpt-first', display_name: 'GPT First', supported_endpoints: ['/responses'], owned_by: 'github' },
        { id: 'gpt-second', display_name: 'GPT Second', supported_endpoints: ['/responses'], owned_by: 'github' },
      ],
      send: async () => Response.json({ output: [{ content: [{ type: 'output_text', text: 'OK' }] }] }),
    },
  });
  t.after(async () => {
    await gateway.close();
    await rm(root, { recursive: true, force: true });
  });

  const landing = await fetch(`${gateway.url}/admin`);
  const cookie = landing.headers.get('set-cookie')?.split(';', 1)[0];
  const admin = (path, options = {}) => fetch(`${gateway.url}${path}`, {
    ...options,
    headers: { Cookie: cookie, ...options.headers },
  });

  // Create initial config + second config (producing a backup of gpt-first).
  for (const model of ['gpt-first', 'gpt-second']) {
    const res = await admin('/admin/api/configure', {
      method: 'POST',
      headers: { Origin: gateway.url, 'Content-Type': 'application/json' },
      body: JSON.stringify({ client: 'codex', provider: 'github', model, confirm: true, restart: false }),
    });
    assert.equal(res.status, 200);
  }
  const codexPath = join(home, '.codex', 'config.toml');
  assert((await readFile(codexPath, 'utf8')).includes('model = "gpt-second"'));

  // List backups & reject path traversal.
  const listed = await (await admin('/admin/api/clients/backups?client=codex')).json();
  assert(listed.backups.length >= 1);
  const backupId = listed.backups[0].id;

  const badTraversal = await admin('/admin/api/clients/restore/preview', {
    method: 'POST',
    headers: { Origin: gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ client: 'codex', backupId: '../proxy.key' }),
  });
  assert.equal(badTraversal.status, 400);
  assert.equal((await badTraversal.json()).error.code, 'INVALID_BACKUP_ID');

  // Preview restore -> sanitized, NEVER contains secretKey.
  const preview = await (await admin('/admin/api/clients/restore/preview', {
    method: 'POST',
    headers: { Origin: gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ client: 'codex', backupId }),
  })).json();
  assert.equal(preview.outcome, 'preview');
  assert(!preview.diffPreview.includes(secretKey));
  assert(preview.diffPreview.includes('<REDACTED>'));
  assert(preview.diffPreview.includes('model = "gpt-first"'));

  // External modification triggers 409 conflict.
  await writeFile(codexPath, '# external edit\n', 'utf8');
  const conflict = await admin('/admin/api/clients/restore', {
    method: 'POST',
    headers: { Origin: gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client: 'codex', backupId, expectedCurrentHash: preview.currentHash, confirm: true,
    }),
  });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error.code, 'CONFIG_FILE_CHANGED_SINCE_PREVIEW');

  // Re-preview and restore cleanly; original gpt-first config is restored and safety backup created.
  const preview2 = await (await admin('/admin/api/clients/restore/preview', {
    method: 'POST',
    headers: { Origin: gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ client: 'codex', backupId }),
  })).json();
  const restored = await (await admin('/admin/api/clients/restore', {
    method: 'POST',
    headers: { Origin: gateway.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client: 'codex', backupId, expectedCurrentHash: preview2.currentHash, confirm: true,
    }),
  })).json();
  assert.equal(restored.outcome, 'success');
  assert.equal(restored.safetyBackupCreated, true);
  assert((await readFile(codexPath, 'utf8')).includes('model = "gpt-first"'));
});
