import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyModelCategory,
  modelSupportedWires,
  supportsAntigravity,
  supportsClaudeMessages,
  supportsCodexResponses,
  supportsWire,
  wireForEndpoint,
} from '../capabilities.mjs';
import {
  createCatalogSyncCoordinator,
  decideCodexSync,
  decideVSCodeSync,
} from '../clientSync.mjs';

test('capabilities.mjs is single source of truth for all 7 gateway wires and ws:/responses exclusion', () => {
  assert.equal(wireForEndpoint('/responses'), 'responses');
  assert.equal(wireForEndpoint('/v1/messages'), 'messages');
  assert.equal(wireForEndpoint('/chat/completions'), 'chat');
  assert.equal(wireForEndpoint('/embeddings'), 'embeddings');
  assert.equal(wireForEndpoint('/v1/embeddings'), 'embeddings');
  assert.equal(wireForEndpoint('/v1/images/generations'), 'images');
  assert.equal(wireForEndpoint('/v1/decisions'), 'decisions');
  assert.equal(wireForEndpoint('/v1/systemone'), 'systemone');
  assert.equal(wireForEndpoint('ws:/responses'), '');

  const wsOnly = { id: 'ws-model', supported_endpoints: ['ws:/responses'] };
  assert.equal(classifyModelCategory(wsOnly), 'others');
  assert.deepEqual(modelSupportedWires(wsOnly), []);
  assert.equal(supportsWire(wsOnly, 'responses'), false);
  assert.equal(supportsCodexResponses(wsOnly), false);

  const embed = { id: 'text-embed-3', capabilities: { type: 'embeddings' }, supported_endpoints: [] };
  assert.equal(classifyModelCategory(embed), 'embedding');
  assert.deepEqual(modelSupportedWires(embed), ['embeddings']);
  assert.equal(supportsWire(embed, 'embeddings'), true);
  assert.equal(supportsCodexResponses(embed), false);

  const claude = { id: 'claude-sonnet-4.5', supported_endpoints: ['/v1/messages'] };
  assert.equal(supportsClaudeMessages(claude), true);
  assert.equal(supportsCodexResponses(claude), false);
});

test('gateway clients use the advertised wire, not the model brand, without overriding capability denials', () => {
  const agnes = { id: 'agnes-3.0-flash', supported_endpoints: ['/v1/chat/completions', '/v1/messages'] };
  for (const supports of [supportsAntigravity, supportsClaudeMessages]) {
    assert(supports(agnes));
    assert(!supports({ ...agnes, supported_endpoints: ['/responses'] }));
    assert(!supports({ ...agnes, policy: { state: 'disabled' } }));
    assert(!supports({ ...agnes, capabilities: { supports: { streaming: false } } }));
    assert(!supports({ ...agnes, capabilities: { supports: { tool_calls: false } } }));
    assert(!supports({ ...agnes, isDefaultAlias: true }));
  }
  assert(!supportsClaudeMessages({ id: 'claude-test', supported_endpoints: ['/chat/completions'] }));
  assert(!supportsAntigravity({ id: 'gemini-test', supported_endpoints: ['/v1/messages'] }));
  for (const id of ['other/model', 'test,new', 'a b', 'b%PATH%', 'a&b', 'x\n', 'x'.repeat(201)]) {
    assert(!supportsAntigravity({ ...agnes, id }), id);
  }
});

test('an edit-only image model cannot be used for generation', () => {
  const model = { category: 'image', capabilities: { type: 'image' }, supported_endpoints: ['/v1/images/edits'] };
  assert.equal(supportsWire(model, 'images'), false);
});

test('coordinator reports mixed results and retries all targets after a failed run', async () => {
  const events = [];
  let n = 0;
  const queue = createCatalogSyncCoordinator({
    runSync: async keys => {
      if (++n === 1) return { updatedClients: ['codex'], results: [{ client: 'vscode', skipped: true, reason: 'partial' }] };
      if (n === 2) throw new Error('simulated failure');
      events.push(keys);
      return { results: [] };
    },
    onSkipped: items => events.push(items[0].reason),
    onUpdated: () => events.push('updated'),
    onFailed: items => events.push(items[0].reason),
  });
  for (let i = 0; i < 3; i++) {
    queue.enqueue(['demo']);
    await queue.whenIdle();
  }
  assert.deepEqual(events, ['updated', 'partial', 'CLIENT_SYNC_FAILED', null]);
});

test('clientSync pure decision functions work without filesystem and coordinator re-evaluates skipped targets on recovery', async () => {
  const skipStale = decideCodexSync({
    targetLabel: 'github-personal/alice',
    rawCatalog: { ok: true, complete: false, stale: true, reason: 'stale_catalog', models: [] },
    currentContent: '',
    buildCatalog: () => ({ models: [{ slug: 'x' }] }),
  });
  assert.equal(skipStale.action, 'skip');
  assert.equal(skipStale.skipped, true);
  assert.equal(skipStale.reason, 'stale_catalog');

  const writeDecision = decideCodexSync({
    targetLabel: 'github-personal/alice',
    rawCatalog: { ok: true, complete: true, models: [{ id: 'gpt-1', supported_endpoints: ['/responses'] }] },
    currentContent: '',
    buildCatalog: models => ({ models: models.map(m => ({ slug: m.id })) }),
  });
  assert.equal(writeDecision.action, 'write');
  assert.equal(writeDecision.modelCount, 1);

  const vscodeSkipped = decideVSCodeSync({
    groups: [
      { vendor: 'customendpoint', models: [{ id: 'a' }] },
      { vendor: 'customendpoint', models: [{ id: 'b' }] },
    ],
    groupTargets: [
      { target: { provider: 'p1', account: 'a1' }, url: 'http://127.0.0.1/v1/responses', targetLabel: 'p1/a1', cacheKey: 'p1:a1' },
      { target: { provider: 'p2', account: 'a2' }, url: 'http://127.0.0.1/v1/responses', targetLabel: 'p2/a2', cacheKey: 'p2:a2' },
    ],
    catalogsByKey: new Map([
      ['p1:a1', { ok: true, complete: true, models: [{ id: 'a2' }] }],
      ['p2:a2', { ok: true, complete: false, partial: true, reason: 'partial_catalog', models: [] }],
    ]),
    buildEntries: models => models,
  });
  assert.equal(vscodeSkipped.action, 'skip');
  assert.equal(vscodeSkipped.skippedTargets.length, 1);

  // Coordinator remembers skipped targets and passes null (full re-evaluation) on subsequent change.
  const calls = [];
  let skipNext = true;
  const coordinator = createCatalogSyncCoordinator({
    runSync: async keys => {
      calls.push(keys === null ? 'ALL' : [...keys]);
      if (skipNext) {
        skipNext = false;
        return { updatedClients: [], results: [{ client: 'codex', skipped: true, reason: 'stale_catalog' }] };
      }
      return { updatedClients: ['codex'], results: [{ client: 'codex', updated: true }] };
    },
  });
  coordinator.enqueue(new Set(['github-personal:alice']));
  await coordinator.whenIdle();
  assert.equal(coordinator.hasSkippedTargets(), true);
  coordinator.enqueue(new Set(['github-personal:alice']));
  await coordinator.whenIdle();
  assert.equal(coordinator.hasSkippedTargets(), false);
  assert.deepEqual(calls, [['github-personal:alice'], 'ALL']);
});
