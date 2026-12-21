import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createStreamUsageCapture,
  normalizeInferenceUsage,
  summarizeInferenceUsage,
} from '../usage.mjs';

test('usage normalizes Responses, Chat and Messages without retaining content', () => {
  assert.deepEqual(normalizeInferenceUsage({
    usage: {
      input_tokens: 100,
      input_tokens_details: { cached_tokens: 40, cache_write_tokens: 10 },
      output_tokens: 20,
      output_tokens_details: { reasoning_tokens: 7 },
      total_tokens: 120,
    },
  }, 'responses'), {
    inputTokens: 100,
    outputTokens: 20,
    cachedTokens: 40,
    cacheWriteTokens: 10,
    reasoningTokens: 7,
    totalTokens: 120,
  });
  assert.deepEqual(normalizeInferenceUsage({
    usage: {
      prompt_tokens: 80,
      completion_tokens: 12,
      total_tokens: 92,
      prompt_tokens_details: { cached_tokens: 32 },
      completion_tokens_details: { reasoning_tokens: 4 },
    },
  }, 'chat'), {
    inputTokens: 80,
    outputTokens: 12,
    cachedTokens: 32,
    reasoningTokens: 4,
    totalTokens: 92,
  });
  assert.deepEqual(normalizeInferenceUsage({
    usage: {
      input_tokens: 60,
      output_tokens: 9,
      cache_read_input_tokens: 25,
      cache_creation_input_tokens: 5,
    },
  }, 'messages'), {
    inputTokens: 60,
    outputTokens: 9,
    cachedTokens: 25,
    cacheWriteTokens: 5,
    totalTokens: 69,
  });
  assert.equal(normalizeInferenceUsage({ content: 'PRIVATE' }, 'responses'), undefined);
});

test('stream capture merges message usage and records only numeric terminal metadata', () => {
  const capture = createStreamUsageCapture('messages');
  capture.observe({ type: 'message_start', message: {
    usage: { input_tokens: 30, cache_read_input_tokens: 12, cache_creation_input_tokens: 2 },
  } }, 1000);
  capture.observe({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'PRIVATE' } }, 1150);
  capture.observe({ type: 'message_delta', usage: { output_tokens: 8 } }, 1250);
  assert.deepEqual(capture.snapshot(), {
    usage: {
      inputTokens: 30,
      outputTokens: 8,
      cachedTokens: 12,
      cacheWriteTokens: 2,
      totalTokens: 38,
    },
    firstTokenAt: 1150,
  });
  assert(!JSON.stringify(capture.snapshot()).includes('PRIVATE'));
});

test('missing, partial and measured zero usage remain distinct in every grouping', () => {
  const now = Date.now();
  for (const usage of [undefined, {}, { totalTokens: 0 }, { inputTokens: 9 }]) {
    const row = { timestamp: new Date(now).toISOString(), action: 'responses', outcome: 'success', model: 'demo', usage };
    const summary = summarizeInferenceUsage([row], '1h', now, 'demo');
    const expected = usage?.totalTokens ?? null;
    assert.equal(summary.byProtocol[0].tokens, expected);
    for (const group of [summary, summary.byModel[0], summary.timeline.at(-1), summary.modelTrend.timeline.at(-1)]) {
      assert.equal(group.totalTokens, expected);
      assert.equal(group.inputTokens, usage?.inputTokens ?? null);
      assert.equal(group.outputTokens, null);
      assert.equal(group.measuredRequests, usage && Object.keys(usage).length ? 1 : 0);
    }
  }
});

test('usage summary keeps coverage, cache hits, latency and protocol/model grouping explicit', () => {
  const now = Date.parse('2026-12-18T07:00:00Z');
  const records = [
    {
      timestamp: '2026-12-18T06:50:00Z', action: 'responses', requestSource: 'client',
      provider: 'github', model: 'gpt-6.1-sol', outcome: 'success', durationMs: 1000,
      firstTokenMs: 300, usage: {
        inputTokens: 100, outputTokens: 20, cachedTokens: 40,
        cacheWriteTokens: 10, reasoningTokens: 4, totalTokens: 120,
      },
    },
    {
      timestamp: '2026-12-18T06:40:00Z', action: 'messages', requestSource: 'admin',
      provider: 'm365', model: 'claude-test', outcome: 'success', durationMs: 2000,
      usage: { inputTokens: 50, outputTokens: 5, cachedTokens: 10, totalTokens: 55 },
    },
    {
      timestamp: '2026-12-18T06:30:00Z', action: 'responses', requestSource: 'client',
      provider: 'github', model: 'gpt-6.1-sol', outcome: 'success', durationMs: 3000,
    },
    {
      timestamp: '2026-12-18T06:20:00Z', action: 'responses', requestSource: 'client',
      provider: 'github', model: 'gpt-6.1-sol', outcome: 'failure', durationMs: 200,
    },
    {
      timestamp: '2026-12-16T06:00:00Z', action: 'responses', provider: 'github',
      model: 'old', outcome: 'success', usage: { totalTokens: 999 },
    },
  ];
  const summary = summarizeInferenceUsage(records, '1h', now);
  assert.equal(summary.totalRequests, 4);
  assert.equal(summary.successfulRequests, 3);
  assert.equal(summary.measuredRequests, 2);
  assert.equal(summary.unknownUsageRequests, 1);
  assert.equal(summary.totalTokens, 175);
  assert.equal(summary.inputTokens, 150);
  assert.equal(summary.cachedTokens, 50);
  assert.equal(summary.cacheHitRate, 31.3);
  assert.equal(summary.p95LatencyMs, 3000);
  assert.equal(summary.firstTokenP95Ms, 300);
  assert.equal(summary.averageOutputTokensPerSecond, 15.5);
  assert.equal(summary.clientRequests, 3);
  assert.equal(summary.adminRequests, 1);
  assert.equal(summary.byModel.length, 2);
  assert.equal(summary.byModel[0].model, 'gpt-6.1-sol');
  assert.equal(summary.byModel[0].averageOutputTokensPerSecond, 28.6);
  assert.equal(summary.byProtocol.length, 2);
  assert.equal(summary.timeline.length, 6);
});

test('model trends preserve overall totals and separate unknown cache usage from zero hits', () => {
  const now = Date.parse('2026-12-18T07:00:00Z');
  const row = (model, hours, inputTokens, cachedTokens) => ({
    model, action: 'responses', outcome: 'success', timestamp: new Date(now - hours * 3600000).toISOString(),
    usage: { inputTokens, cachedTokens, outputTokens: 1 },
  });
  const result = summarizeInferenceUsage([
    row('a', 0, 100, 80), row('a', 0.5, 300, 0), row('a', 1.5, 100), row('b', 0, 100, 100),
  ], '24h', now, 'a');
  assert.equal(result.cacheHitRate, 36);
  assert.equal(result.timeline.at(-1).inputTokens, 500);
  assert.equal(result.modelTrend.cacheHitRate, 20);
  assert.equal(result.byModel.find(item => item.model === 'a').cacheHitRate, 20);
  assert.equal(result.modelTrend.timeline.at(-1).inputTokens, 400);
  assert.equal(result.modelTrend.timeline.at(-1).cacheHitRate, 20);
  assert.equal(result.modelTrend.timeline.at(-2).cacheHitRate, null);
});

test('per-model usage counts failed and usage-less requests accurately without faking 100% coverage or zero tokens', () => {
  const now = Date.parse('2026-12-18T07:00:00Z');
  const records = [
    {
      timestamp: '2026-12-18T06:50:00Z', action: 'responses', provider: 'github-personal',
      providerAccount: 'alice', model: 'gpt-mixed', outcome: 'failure', durationMs: 120,
    },
    {
      timestamp: '2026-12-18T06:52:00Z', action: 'responses', provider: 'github-personal',
      providerAccount: 'alice', model: 'gpt-mixed', outcome: 'success', durationMs: 400,
    },
    {
      timestamp: '2026-12-18T06:55:00Z', action: 'responses', provider: 'github-personal',
      providerAccount: 'alice', model: 'gpt-mixed', outcome: 'success', durationMs: 600,
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
    },
    {
      timestamp: '2026-12-18T06:56:00Z', action: 'chat', provider: 'github-personal',
      providerAccount: 'alice', model: 'gpt-no-usage', outcome: 'success', durationMs: 250,
    },
    {
      timestamp: '2026-12-18T06:57:00Z', action: 'chat', provider: 'github-personal',
      outcome: 'failure', durationMs: 50,
    },
  ];
  const summary = summarizeInferenceUsage(records, '1h', now);
  assert.equal(summary.totalRequests, 5);
  assert.equal(summary.successfulRequests, 3);
  assert.equal(summary.failedRequests, 2);
  assert.equal(summary.unattributedRequests, 1);

  const mixed = summary.byModel.find(item => item.model === 'gpt-mixed');
  assert.equal(mixed.requests, 3);
  assert.equal(mixed.successfulRequests, 2);
  assert.equal(mixed.failedRequests, 1);
  assert.equal(mixed.measuredRequests, 1);
  assert.equal(mixed.unknownUsageRequests, 1);
  assert.equal(mixed.coveragePercent, 50);
  assert.equal(mixed.averageLatencyMs, 500);
  assert.equal(mixed.totalTokens, 150);

  const noUsage = summary.byModel.find(item => item.model === 'gpt-no-usage');
  assert.equal(noUsage.requests, 1);
  assert.equal(noUsage.successfulRequests, 1);
  assert.equal(noUsage.measuredRequests, 0);
  assert.equal(noUsage.coveragePercent, 0);
  assert.equal(noUsage.totalTokens, null);
  assert.equal(noUsage.inputTokens, null);
  assert.equal(noUsage.outputTokens, null);
  assert.equal(noUsage.averageLatencyMs, 250);

  const totalTimelineRequests = summary.timeline.reduce((sum, bucket) => sum + bucket.requests, 0);
  assert.equal(totalTimelineRequests, 5);
});
