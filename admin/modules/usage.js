import {
  emptyState,
  esc,
  formatBytes,
  formatDuration,
  formatPercent,
  formatTime,
  formatTokens,
  icon,
  overviewMetric,
} from './format.js';

export function renderUsageTimeline(summary, showCache = false) {
  if (!summary || !summary.timeline?.some(bucket => bucket.totalTokens > 0)) {
    return emptyState('这段时间还没有可统计的 usage',
      '请求成功并返回 token usage 后，会在这里显示输入、输出与缓存趋势。', '', true);
  }
  const maximum = Math.max(1, ...summary.timeline.map(bucket => bucket.totalTokens));
  return `<div class="usage-timeline">${summary.timeline.map((bucket, index) => {
    const input = bucket.totalTokens ? bucket.inputTokens / maximum * 100 : 0;
    const output = bucket.totalTokens ? bucket.outputTokens / maximum * 100 : 0;
    const label = summary.range === '7d' || summary.range === '30d'
      ? new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit' }).format(new Date(bucket.timestamp))
      : new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' }).format(new Date(bucket.timestamp));
    const tooltip = `${label} · 输入 ${formatTokens(bucket.inputTokens)} · 输出 ${formatTokens(bucket.outputTokens)}`
      + (showCache ? ` · 缓存命中率 ${formatPercent(bucket.cacheHitRate, 1)}` : '');
    return `<div class="usage-time-bucket" title="${esc(tooltip)}" aria-label="${esc(tooltip)}" role="img">
      ${showCache && Number.isFinite(bucket.cacheHitRate) ? `<i class="cache-point" style="bottom:${bucket.cacheHitRate}%"></i>` : ''}
      <div class="usage-time-bars">
        <span class="usage-input" style="height:${Math.max(bucket.inputTokens ? 4 : 0, input)}%"></span>
        <span class="usage-output" style="height:${Math.max(bucket.outputTokens ? 4 : 0, output)}%"></span>
      </div>
      <span>${index === 0 || index === summary.timeline.length - 1
        || index === Math.floor(summary.timeline.length / 2) ? esc(label) : ''}</span>
    </div>`;
  }).join('')}</div>
  <div class="usage-legend"><span><i class="usage-input"></i>输入</span><span><i class="usage-output"></i>输出</span>
    ${showCache ? '<span><i class="cache-point"></i>缓存命中率（0–100%）</span>' : ''}</div>`;
}

export function renderUsageModels(summary, { providerName }) {
  if (!summary?.byModel?.length) {
    return emptyState('暂无模型消耗', '完成一次经过网关的推理请求后，模型统计会出现在这里。', '', true);
  }
  return `<div class="table-wrap"><table class="data-table">
    <thead><tr><th>模型</th><th>请求</th><th>Total tokens</th><th>Input / Output</th><th>缓存命中</th><th>P95 / tok/s</th></tr></thead>
    <tbody>${summary.byModel.map(item => {
      const hitRate = item.cacheHitRate;
      const successful = item.successfulRequests ?? item.requests;
      const failed = item.failedRequests ?? 0;
      return `<tr>
        <td><div class="table-primary mono">${esc(item.model)}</div><div class="table-secondary">${esc(providerName(item.provider))}${item.providerAccount || item.githubAccount ? ` · ${esc(item.providerAccount || item.githubAccount)}` : ''} · ${item.measuredRequests}/${successful} 成功请求有 usage${failed ? ` · ${failed} 失败` : ''}</div></td>
        <td>${item.requests}${failed ? `<div class="table-secondary">${successful} 成功</div>` : ''}</td>
        <td class="mono">${formatTokens(item.totalTokens)}</td>
        <td class="mono">${formatTokens(item.inputTokens)} / ${formatTokens(item.outputTokens)}</td>
        <td>${hitRate === null ? '—' : formatPercent(hitRate, hitRate % 1 ? 1 : 0)}</td>
        <td class="mono">${formatDuration(item.p95LatencyMs)}<div class="table-secondary">${Number.isFinite(item.averageOutputTokensPerSecond) ? `${item.averageOutputTokensPerSecond.toFixed(1)} tok/s` : '— tok/s'}</div></td>
      </tr>`;
    }).join('')}</tbody>
  </table></div>`;
}

export function renderUsageHistoryPanel({ history, loading, error }) {
  if (loading && !history) {
    return '<div class="usage-loading"><span class="skeleton skeleton-panel"></span></div>';
  }
  if (error) {
    return `<div class="callout error">${icon('alert')}<span>长期用量读取失败：${esc(error)}</span></div>`;
  }
  if (!history) {
    return emptyState('暂无长期用量数据', '点击刷新以同步本机按日汇总。', '', true);
  }
  const rows = (history.days || []).slice().reverse().map(day => `<tr>
    <td class="mono">${esc(day.date)}</td>
    <td>${day.requests}（${day.successfulRequests} 成功 · ${day.failedRequests} 失败）</td>
    <td class="mono">${formatTokens(day.totalTokens)}</td>
    <td class="mono">${formatTokens(day.inputTokens)} / ${formatTokens(day.outputTokens)}</td>
    <td class="mono">${formatTokens(day.cachedTokens)}</td>
  </tr>`).join('');
  return `<section class="usage-local-section">
    <header class="usage-section-heading">
      <div><h2>本机长期按日趋势</h2><p>按 UTC 日汇总全部账户。读取时从近期日志增量更新，未覆盖的日期不补零。</p>
      ${history.legacyCounts ? '<p>包含旧版汇总，历史可能重复，未回填旧日志。</p>' : ''}</div>
      <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
        <label style="display:inline-flex;align-items:center;gap:6px;font-size:13px">
          <input id="historyEnabledToggle" type="checkbox" ${history.enabled ? 'checked' : ''}>启用长期汇总
        </label>
        <select id="historyRetentionSelect" class="filter-select" aria-label="保留天数">
          ${[30, 90, 180, 365].map(d => `<option value="${d}" ${history.retentionDays === d ? 'selected' : ''}>保留 ${d} 天</option>`).join('')}
        </select>
        <button class="button small secondary" data-action="clear-usage-history">清空长期记录</button>
      </div>
    </header>
    <div class="usage-metrics">
      ${overviewMetric('累计 Token', formatTokens(history.totals?.totalTokens), `近 ${history.windowDays} 天窗口内有记录日`)}
      ${overviewMetric('累计请求', String(history.totals?.requests ?? 0), `${history.totals?.successfulRequests ?? 0} 成功 · ${history.totals?.measuredRequests ?? 0} 有 usage`)}
      ${overviewMetric('已覆盖天数', `${history.coveredDays} 天`, `未覆盖 ${history.uncoveredDays} 天（不补零）`)}
      ${overviewMetric('本机存储占用', formatBytes(history.storageBytes), `上限 ${formatBytes(history.maxBytes)}`)}
    </div>
    <section class="usage-models-panel" style="margin-top:16px">
      <header class="section-header"><div><h2>按日明细</h2><p>仅展示存在真实请求的日期</p></div></header>
      ${rows ? `<div class="table-wrap"><table class="data-table">
        <thead><tr><th>日期 (UTC)</th><th>请求</th><th>Total tokens</th><th>Input / Output</th><th>缓存读取</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>` : emptyState('暂无按日记录', '经过网关完成推理后会自动按日聚合（关闭开关后将不再写入）。', '', true)}
    </section>
  </section>`;
}
