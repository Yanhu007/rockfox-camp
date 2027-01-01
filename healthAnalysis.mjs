import { isInferenceInRange } from './usage.mjs';

const INFERENCE_ACTIONS = new Set(['chat', 'messages', 'responses']);
const REMOTE_ADMISSION_CODES = new Set([
  'REMOTE_QUOTA_EXCEEDED',
  'REMOTE_RATE_LIMITED',
  'REMOTE_CONCURRENCY_LIMITED',
  'REMOTE_GATEWAY_BUSY',
  'INVALID_REMOTE_KEY',
  'REMOTE_KEY_REVOKED',
  'REMOTE_KEY_EXPIRED',
  'REMOTE_KEY_ROTATED',
  'REMOTE_ACCESS_DISABLED',
]);

function isLocalLimit(record) {
  return ['GATEWAY_BUSY', 'CONCURRENCY_LIMIT_EXCEEDED'].includes(record.code);
}

function isRemoteAdmissionRejection(record) {
  return record.requestSource === 'remote' && REMOTE_ADMISSION_CODES.has(record.code);
}

function isRateLimitRecord(record) {
  if (isLocalLimit(record)) return false;
  return record.status === 429 || /HTTP_429|RATE_LIMIT/i.test(String(record.code || ''));
}

function isAuthRecord(record) {
  return record.status === 401
    || /HTTP_401|LOGIN_REQUIRED|ACCOUNT_UNAVAILABLE|INVALID_PROVIDER_TOKEN/i.test(String(record.code || ''));
}

function isPolicyRecord(record) {
  return record.status === 403 || /HTTP_403|NOT_AUTHORIZED/i.test(String(record.code || ''));
}

export function isClientInference(record, now) {
  return record.requestSource === 'client' && isInferenceInRange(record, now - 86_400_000, now);
}

export function clientHealth(records, client, now = Date.now()) {
  const rows = records.filter(r => r.clientId === client && isClientInference(r, now));
  const successful = rows.filter(r => r.outcome === 'success').length;
  const failures = {};
  for (const r of rows) {
    if (r.outcome === 'success') continue;
    const reason = isLocalLimit(r) ? 'localLimit' : isAuthRecord(r) ? 'auth'
      : isPolicyRecord(r) ? 'policy' : isRateLimitRecord(r) ? 'quota'
        : r.outcome === 'timeout' ? 'timeout' : r.outcome === 'cancelled' ? 'cancelled' : 'other';
    failures[reason] = (failures[reason] || 0) + 1;
  }
  const last = rows.at(-1);
  const failed = rows.findLast(r => r.outcome !== 'success');
  return {
    requests: rows.length, successful, failures,
    successRate: rows.length ? Math.round(1000 * successful / rows.length) / 10 : null,
    lastCall: last && { id: last.id, timestamp: last.timestamp, outcome: last.outcome },
    lastFailure: failed && { id: failed.id, code: failed.code, status: failed.status, timestamp: failed.timestamp,
      provider: failed.provider, account: failed.providerAccount || failed.githubAccount },
  };
}

export function analyzeRuntimeHealth({
  records = [],
  providers = [],
  now = Date.now(),
  windowMs = 60 * 60_000,
  minSamples = 3,
} = {}) {
  const cutoff = now - windowMs;
  const windowMinutes = Math.round(windowMs / 60_000);
  const recent = records.filter(record =>
    Number.isFinite(Date.parse(record.timestamp))
    && Date.parse(record.timestamp) >= cutoff
    && Date.parse(record.timestamp) <= now);
  const recentInference = recent.filter(record =>
    INFERENCE_ACTIONS.has(record.action) && !isLocalLimit(record) && !isRemoteAdmissionRejection(record));
  const findings = [];

  // 1. Active catalog/auth findings from current provider summaries (immediate, observable state).
  for (const provider of providers) {
    if (!provider.supported) continue;
    for (const account of provider.accounts || []) {
      const accountId = account.login || account.id;
      const target = `${provider.id}/${accountId}`;
      if (account.auth?.state && account.auth.state !== 'ready') {
        findings.push({
          id: `auth:${target}`,
          severity: 'high',
          category: 'auth_failed',
          target,
          provider: provider.id,
          account: accountId,
          title: `${target} 凭据不可用`,
          explanation: `当前账户身份状态为 ${account.auth.detail || '异常'}，无法通过该账户获取实时模型或发起推理。`,
          suggestion: '前往「供应商连接」重新认证该账户；其他健康账户不受影响。',
          evidence: {
            sampleCount: 1,
            failedCount: 1,
            lastErrorCode: account.auth.error || 'AUTH_UNAVAILABLE',
            latestRequestId: null,
            lastEventAt: account.catalog?.lastAttemptAt || null,
          },
        });
      } else if (account.catalog?.stale) {
        findings.push({
          id: `stale:${target}`,
          severity: 'medium',
          category: 'catalog_stale',
          target,
          provider: provider.id,
          account: accountId,
          title: `${target} 目录刷新失败（保留陈旧缓存）`,
          explanation: `最近一次目录刷新返回 ${account.catalog.error || '上游错误'}，当前继续展示上次成功缓存，并已暂停客户端自动同步以防覆盖。`,
          suggestion: '稍后点击「刷新目录」确认恢复；恢复后跳过同步的客户端会自动重新评估。',
          evidence: {
            sampleCount: 1,
            failedCount: 1,
            lastErrorCode: account.catalog.error || 'CATALOG_STALE',
            latestRequestId: null,
            lastEventAt: account.catalog.lastAttemptAt || account.catalog.lastSuccessAt || null,
          },
        });
      } else if (account.catalog?.error) {
        findings.push({
          id: `catalog:${target}`,
          severity: account.catalog.state === 'policy_blocked' ? 'high' : 'medium',
          category: account.catalog.state || 'catalog_error',
          target,
          provider: provider.id,
          account: accountId,
          title: `${target} 模型目录不可用`,
          explanation: `目录检查失败（${account.catalog.error}），当前无可用目录缓存。`,
          suggestion: account.catalog.state === 'policy_blocked'
            ? '检查该账户所属组织的 Copilot 策略授权，或改用其他已授权账户。'
            : '刷新目录并检查上游连通性。',
          evidence: {
            sampleCount: 1,
            failedCount: 1,
            lastErrorCode: account.catalog.error,
            latestRequestId: null,
            lastEventAt: account.catalog.lastAttemptAt || null,
          },
        });
      }
    }
  }

  // 2. Per-target recent inference trend analysis (requires >= minSamples, clears once recovered).
  const byTarget = new Map();
  for (const record of recentInference) {
    const provider = record.provider || 'unknown';
    const account = record.providerAccount || record.githubAccount || 'unattributed';
    const key = `${provider}/${account}`;
    if (!byTarget.has(key)) byTarget.set(key, []);
    byTarget.get(key).push(record);
  }

  const busy = recent.filter(isLocalLimit);
  if (busy.length) {
    const latest = busy.at(-1);
    const recovered = recentInference.filter(r => r.outcome === 'success'
      && Date.parse(r.timestamp) > Date.parse(latest.timestamp)).length >= 2;
    if (busy.length >= minSamples && !recovered) findings.push({
      id: 'admission:gateway', category: 'local_limit', severity: 'low', target: 'gateway',
      provider: null, account: null, title: '本机网关准入受限',
      explanation: `近 ${windowMinutes} 分钟有 ${busy.length} 次本机拒绝，未发送至上游。`,
      suggestion: '检查本机并发数及网关是否正在停止。',
      evidence: { sampleCount: busy.length, failedCount: busy.length, lastErrorCode: latest.code,
        phase: 'admission', latestRequestId: latest.id || null, lastEventAt: latest.timestamp },
    });
  }
  for (const [target, list] of byTarget.entries()) {
    list.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    if (list.length < minSamples) continue;

    // Recovery condition: if the latest 2 consecutive requests succeeded, treat previous burst as recovered.
    const latestTwo = list.slice(-2);
    if (latestTwo.length === 2 && latestTwo.every(r => r.outcome === 'success')) continue;

    const failed = list.filter(r => r.outcome !== 'success');
    const failureRate = failed.length / list.length;
    if (failed.length < 2 || failureRate < 0.3) continue;

    const latestFailed = failed.at(-1);
    const rateLimited = failed.filter(isRateLimitRecord).length;
    const authErrors = failed.filter(isAuthRecord).length;
    const policyErrors = failed.filter(isPolicyRecord).length;
    const [provider, account] = target.split('/');

    let category = 'upstream_error';
    let severity = 'medium';
    let title = `${target} 近期推理失败率偏高`;
    let explanation = `近 ${windowMinutes} 分钟内 ${list.length} 次推理中有 ${failed.length} 次失败（${Math.round(failureRate * 100)}%），最近错误为 ${latestFailed.code || `HTTP ${latestFailed.status}`}。`;
    let suggestion = '点击「查看证据」定位最近一次失败诊断，核对模型、协议及上游状态。';

    if (rateLimited >= Math.ceil(failed.length / 2)) {
      category = 'rate_limited';
      severity = 'medium';
      title = `${target} 触发上游限流 (429)`;
      explanation = `近 ${windowMinutes} 分钟内出现 ${rateLimited}/${list.length} 次上游限流。`;
      suggestion = '降低并发频率、等待额度/限流窗口恢复，或手动选择其他可用账户（系统不会自动切换账户）。';
    } else if (authErrors >= Math.ceil(failed.length / 2)) {
      category = 'auth_failed';
      severity = 'high';
      title = `${target} 多次出现认证失败 (401)`;
      explanation = `近 ${windowMinutes} 分钟内出现 ${authErrors}/${list.length} 次认证拒绝。`;
      suggestion = '前往「供应商连接」重新登录该账户，并验证单次推理。';
    } else if (policyErrors >= Math.ceil(failed.length / 2)) {
      category = 'policy_blocked';
      severity = 'high';
      title = `${target} 多次被策略拒绝 (403)`;
      explanation = `近 ${windowMinutes} 分钟内出现 ${policyErrors}/${list.length} 次策略拒绝。`;
      suggestion = '核对所选模型是否受组织策略限制，或在「模型目录」中重新核对可用模型。';
    }

    findings.push({
      id: `inference:${target}`,
      severity,
      category,
      target,
      provider,
      account: account === 'unattributed' ? null : account,
      title,
      explanation,
      suggestion,
      evidence: {
        sampleCount: list.length,
        failedCount: failed.length,
        failureRatePercent: Math.round(failureRate * 1000) / 10,
        model: latestFailed.model || null,
        protocol: latestFailed.action,
        phase: latestFailed.phase || null,
        requestSource: latestFailed.requestSource || null,
        lastErrorCode: latestFailed.code || `HTTP_${latestFailed.status || 'UNKNOWN'}`,
        latestRequestId: latestFailed.id || null,
        lastEventAt: latestFailed.timestamp,
      },
    });
  }

  const status = findings.length > 0
    ? 'attention'
    : !byTarget.size || [...byTarget.values()].some(list => list.length < minSamples)
      ? 'insufficient_data'
      : 'healthy';

  return {
    status,
    windowMinutes,
    minSamples,
    evaluatedRequests: recentInference.length,
    localRejections: busy.length,
    findings,
  };
}
