import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createAccountUsage,
  normalizeBillingReport,
  normalizeCopilotQuota,
} from '../accountUsage.mjs';

test('Copilot quota normalization matches PM Studio without fabricating unavailable meters', () => {
  assert.deepEqual(normalizeCopilotQuota({
    copilot_plan: 'enterprise',
    quota_reset_date_utc: '2027-01-01T00:00:00Z',
    quota_snapshots: {
      premium_interactions: { entitlement: 100, remaining: 70, percent_remaining: 71.7 },
    },
  }), {
    source: 'copilot-quota-snapshot',
    plan: 'enterprise',
    unlimited: false,
    entitlement: 100,
    remaining: 70,
    usedPercent: 28.3,
    percentRemaining: 71.7,
    resetsAt: '2027-01-01T00:00:00Z',
  });
  assert.equal(normalizeCopilotQuota({
    quota_snapshots: { premium_interactions: { unlimited: true, entitlement: 100, remaining: 99 } },
  }).usedPercent, null);
  assert.equal(normalizeCopilotQuota({
    quota_snapshots: { premium_interactions: { entitlement: 'bad', remaining: 5 } },
  }).usedPercent, null);
});

test('billing report normalization exposes only allowlisted aggregate fields', () => {
  const result = normalizeBillingReport({
    timePeriod: { year: 2026, month: 12 },
    user: 'PRIVATE_ACCOUNT',
    usageItems: [
      {
        product: 'Copilot',
        sku: 'Copilot AI Credits',
        model: 'gpt-6.1-sol',
        unitType: 'credits',
        pricePerUnit: 0.01,
        grossQuantity: 100,
        discountQuantity: 20,
        netQuantity: 80,
        grossAmount: 1,
        discountAmount: 0.2,
        netAmount: 0.8,
        tokenInput: 1000,
        tokenOutput: 200,
        tokenCacheRead: 400,
      },
    ],
  });
  assert.equal(result.period.year, 2026);
  assert.equal(result.totals.netQuantity, 80);
  assert.equal(result.totals.netAmount, 0.8);
  assert.equal(result.totals.tokenInput, 1000);
  assert.equal(result.byModel[0].model, 'gpt-6.1-sol');
  assert(!JSON.stringify(result).includes('PRIVATE_ACCOUNT'));
});

test('account usage uses the existing bearer token without exposing raw responses', async () => {
  const calls = [];
  const client = createAccountUsage({
    tokenProvider: async (_signal, account) => `PRIVATE_TOKEN:${account || 'default'}`,
    now: () => Date.parse('2026-12-18T07:00:00Z'),
    fetch: async (url, init) => {
      calls.push({ url, authorization: init.headers.Authorization });
      if (url.endsWith('/copilot_internal/user')) {
        return Response.json({
          copilot_plan: 'enterprise',
          quota_reset_date_utc: '2027-01-01T00:00:00Z',
          quota_snapshots: { premium_interactions: { entitlement: 100, remaining: 60 } },
          private_entitlement_payload: 'PRIVATE',
        });
      }
      if (url.endsWith('/user')) return Response.json({ login: 'octocat', id: 123 });
      if (url.includes('/user/orgs')) return Response.json([{ login: 'sample-org' }]);
      return Response.json({ usageItems: [] });
    },
  });
  const quota = await client.quota('work-account', AbortSignal.timeout(1000));
  assert.equal(quota.usedPercent, 40);
  assert.equal(quota.plan, 'enterprise');
  assert.equal(quota.fetchedAt, '2026-12-18T07:00:00.000Z');
  assert.equal(quota.account, 'work-account');
  assert(!JSON.stringify(quota).includes('PRIVATE'));

  const scopes = await client.billingScopes('work-account', AbortSignal.timeout(1000));
  assert.equal(scopes.user.login, 'octocat');
  assert.deepEqual(scopes.organizations, ['sample-org']);
  const billing = await client.billing({
    scope: 'user', account: 'octocat', year: 2026, month: 12, githubAccount: 'work-account',
  }, AbortSignal.timeout(1000));
  assert.equal(billing.aiCredits.status, 'available');
  assert.equal(billing.premiumRequests.status, 'available');
  assert(calls.length >= 5);
  assert(calls.every(call => call.authorization === 'Bearer PRIVATE_TOKEN:work-account'));
  assert(!JSON.stringify(billing).includes('PRIVATE_TOKEN'));
});

test('managed GitHub usernames with underscores remain valid billing account identifiers', async () => {
  const client = createAccountUsage({
    tokenProvider: async () => 'token',
    fetch: async url => {
      if (url.endsWith('/user')) return Response.json({ login: 'yanhu_microsoft' });
      if (url.includes('/user/orgs')) return Response.json([]);
      return Response.json({ usageItems: [] });
    },
  });
  const scopes = await client.billingScopes('yanhu_microsoft', AbortSignal.timeout(1000));
  assert.equal(scopes.user.login, 'yanhu_microsoft');
  const billing = await client.billing({
    scope: 'user', account: scopes.user.login, year: 2026, month: 12,
    githubAccount: 'yanhu_microsoft',
  }, AbortSignal.timeout(1000));
  assert.equal(billing.account, 'yanhu_microsoft');
});

test('account usage uses the selected Provider API host and preserves Provider identity', async () => {
  const calls = [];
  const client = createAccountUsage({
    tokenProvider: async (_signal, account, provider) => {
      calls.push({ account, provider });
      return 'host-token';
    },
    fetch: async url => {
      calls.push({ url });
      return Response.json({
        copilot_plan: 'enterprise',
        quota_snapshots: { premium_interactions: { unlimited: true } },
      });
    },
  });
  const quota = await client.quota(
    'shared',
    AbortSignal.timeout(1000),
    'microsoft-ghe',
  );
  assert.equal(quota.provider, 'microsoft-ghe');
  assert.deepEqual(calls[0], { account: 'shared', provider: 'microsoft-ghe' });
  assert.equal(calls[1].url, 'https://api.microsoft.ghe.com/copilot_internal/user');
});

test('billing 403 is represented as permission state rather than fabricated zero usage', async () => {
  const client = createAccountUsage({
    tokenProvider: async () => 'token',
    fetch: async () => new Response('', { status: 403 }),
  });
  const billing = await client.billing({
    scope: 'organization', account: 'sample-org', year: 2026, month: 12,
  }, AbortSignal.timeout(1000));
  assert.deepEqual(billing.aiCredits, { status: 'forbidden', httpStatus: 403 });
  assert.deepEqual(billing.premiumRequests, { status: 'forbidden', httpStatus: 403 });
  await assert.rejects(
    client.quota('blocked-account', AbortSignal.timeout(1000)),
    { code: 'COPILOT_QUOTA_HTTP_403' },
  );
});
