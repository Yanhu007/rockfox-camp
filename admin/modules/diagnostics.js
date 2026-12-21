import {
  ERROR_LABELS,
  actionLabel,
  esc,
  formatDuration,
  formatTime,
  statusBadge,
} from './format.js';

export function logAccount(record) {
  return record.providerAccount || record.githubAccount || '';
}

export function filterLogRows(logs, { search, outcome, providerFilter, actionFilter, providerName }) {
  const query = String(search || '').trim().toLowerCase();
  return (logs || []).filter(record => {
    const provider = record.provider || '';
    const account = logAccount(record);
    const text = [
      record.id,
      record.action,
      record.code,
      record.model,
      provider,
      account,
      providerName(provider),
      record.status,
      record.requestSource,
    ].join(' ').toLowerCase();
    return (!query || text.includes(query))
      && (outcome === 'all' || (outcome === 'issues'
        ? record.action !== 'unknown' && record.outcome !== 'success' : record.outcome === outcome))
      && (actionFilter === 'all' || record.action === actionFilter)
      && ['all', provider, `${provider}/${account}`].includes(providerFilter);
  }).reverse();
}

export function renderRequestTable(records, { recent = false, providerName }) {
  return `<div class="request-list">${records.map((record, index) => {
    const account = logAccount(record);
    const route = record.provider
      ? `${providerName(record.provider)}${account ? ` / ${account}` : ''}`
      : '网关';
    return `<button class="request-row" data-action="${recent ? 'open-log-index' : 'open-diagnostic'}" data-index="${index}" data-record="${index}" data-record-id="${esc(record.id || '')}">
      <time>${esc(formatTime(record.timestamp, !recent))}</time>
      <span>${esc(actionLabel(record.action))}<small>${esc(record.requestSource === 'admin' ? '控制台' : '客户端')}</small></span>
      <span>${esc(route)}<small class="mono">${esc(record.model || '—')}</small></span>
      <span>${statusBadge(record.outcome)}<small>HTTP ${esc(record.status || '—')}</small></span>
      <span class="mono">${esc(formatDuration(record.durationMs))}</span>
      ${record.code ? `<span class="log-error mono">${esc(record.code)} · ${esc(ERROR_LABELS[record.code] || '')}</span>` : ''}
    </button>`;
  }).join('')}</div>`;
}
