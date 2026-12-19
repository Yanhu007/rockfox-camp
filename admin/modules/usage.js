import {
  emptyState,
  esc,
  formatDuration,
  formatPercent,
  formatTime,
  formatTokens,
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
