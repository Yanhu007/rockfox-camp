import { randomUUID } from 'node:crypto';
import { ProxyError } from '../../state.mjs';

export function createConnectionPlans(now = Date.now) {
  const plans = new Map();
  return {
    remember(summary) {
      if (summary.selectModel) return summary;
      const { client, provider, account, model, launch, revision, action } = summary;
      const planId = randomUUID();
      const expiresAt = now() + 5 * 60_000;
      if (plans.size >= 128) plans.delete(plans.keys().next().value);
      plans.set(planId, { expiresAt, target: { client, provider, account, model, launch, revision, action } });
      return { ...summary, planId, expiresAt };
    },
    consume({ planId, client, confirm, restart, replace, ...changes }) {
      const plan = plans.get(planId);
      if (!plan || plan.expiresAt <= now()) throw new ProxyError('CLIENT_PLAN_EXPIRED', 409);
      if (confirm !== true) throw new ProxyError('CONFIGURATION_CONFIRMATION_REQUIRED', 409);
      if (client !== plan.target.client || Object.entries(changes).some(([key, value]) =>
        !Object.hasOwn(plan.target, key) || plan.target[key] !== value)) {
        throw new ProxyError('CONFIG_TARGET_CHANGED_SINCE_PREVIEW', 409);
      }
      // Consume before the first await; a lost response must not launch a second session.
      plans.delete(planId);
      return { ...plan.target, confirm, restart, replace };
    },
  };
}
