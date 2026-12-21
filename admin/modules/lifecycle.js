export function primaryClientAction({ kind, sessionClient, installation, restartRequired }) {
  if (kind === 'cli' || sessionClient === 'cli') return 'session';
  if (!installation.running) return 'start';
  return restartRequired ? 'restart' : 'open';
}

export function lifecycleIssue(app, action) {
  if (app.status !== 'installed') return app.code || 'CLIENT_OPEN_UNAVAILABLE';
  if (action !== 'session' && typeof app.running !== 'boolean') return app.code || 'CLIENT_RUNNING_UNKNOWN';
  if (action === 'restart') return app.capabilities?.restart || app.capabilities?.start
    || (!Number.isInteger(app.pid) || !Number.isFinite(app.startedAt) ? 'CLIENT_RUNNING_UNKNOWN' : null);
  return app.capabilities?.[action] || null;
}

export function sameDesktopState(a, b) {
  return a.status === b.status && a.running === b.running && a.path === b.path && a.version === b.version
    && a.appId === b.appId && (a.pid ?? null) === (b.pid ?? null) && (a.startedAt ?? null) === (b.startedAt ?? null);
}
