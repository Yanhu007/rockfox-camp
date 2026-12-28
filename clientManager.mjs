import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  CLIENT_REGISTRY, compareVersions, detectClient, openClaudeCodeSession, openCodexCliSession, openDesktop, supportsClient,
} from './clientRegistry.mjs';
import { installClient, resolveLatestClientRelease } from './clientInstaller.mjs';
import { ProxyError, writePrivate } from './state.mjs';

const terminal = new Set(['completed', 'failed', 'cancelled']);
const active = job => job && !terminal.has(job.phase);
const UPDATE_CACHE_TTL_MS = 30 * 60_000;

export function createClientManager({
  directory, home, platform, env, arch = process.arch, registry = CLIENT_REGISTRY,
  detect = detectClient,
  resolve = (entry, p, a) => resolveLatestClientRelease(entry, p, a, { allowFallback: true }),
  resolveLatest = (entry, p, a) => resolveLatestClientRelease(entry, p, a, { allowFallback: false }),
  install = installClient, open = openDesktop,
  openSession = openCodexCliSession,
  openClaudeSession = openClaudeCodeSession,
}) {
  const byId = new Map(registry.map(entry => [entry.id, entry]));
  const file = directory && join(directory, 'client-hub.json');
  const inspections = new Map();
  const probes = new Map();
  const updates = new Map();
  const updateChecks = new Map();
  const launching = new Set();
  let data;
  let queue = Promise.resolve();
  let task;
  let cancel;
  let liveProgress = null;
  const previews = new Map();
  const upgradePreviews = new Map();

  function attachProgress(job) {
    if (!job) return null;
    if (liveProgress && liveProgress.jobId === job.id && active(job)) {
      const { jobId: _id, ...progress } = liveProgress;
      return { ...job, progress };
    }
    return job;
  }

  function serial(fn) {
    const result = queue.then(fn);
    queue = result.catch(() => {}); // Return failures to the caller without blocking later operations.
    return result;
  }
  async function persist(next) {
    if (file) await writePrivate(file, JSON.stringify(next));
    data = next;
  }
  function entry(id) {
    if (!byId.has(id)) throw new ProxyError('INVALID_CLIENT', 400);
    return byId.get(id);
  }
  function automatic(id) {
    return Boolean(entry(id).installer && file) && !inspections.get(id)?.manual
      && (((id === 'codex-cli' || id === 'claude-code') && supportsClient(entry(id), platform, arch))
        || (platform === 'darwin' && arch === 'arm64')
        || (platform === 'win32' && ['x64', 'arm64'].includes(arch)
          && ['claude', 'vscode', 'antigravity-app', 'antigravity-cli'].includes(id))
        || (id === 'antigravity-cli' && platform === 'linux' && arch === 'x64'))
      && (install !== installClient || (home === homedir() && process.platform === platform && process.arch === arch));
  }
  async function inspect(id) {
    const definition = entry(id);
    if (probes.has(id)) return probes.get(id);
    const probe = (async () => {
      let result;
      try {
        result = supportsClient(definition, platform, arch)
          ? await detect(definition, { home, platform, env, arch }) : { status: 'unsupported' };
      } catch (error) {
        result = { status: 'error', code: error instanceof ProxyError ? error.code : 'CLIENT_DETECTION_FAILED' };
      }
      const inspection = { ...result, checkedAt: new Date().toISOString() };
      inspections.set(id, inspection);
      return inspection;
    })();
    probes.set(id, probe);
    try { return await probe; } finally { probes.delete(id); }
  }
  function currentUpdate(id, installation) {
    const cached = updates.get(id);
    if (!cached) return null;
    if (installation?.status === 'installed' && installation.version && cached.latestVersion) {
      const newer = (compareVersions(cached.latestVersion, installation.version) ?? 0) > 0;
      if (!newer && cached.updateAvailable) {
        return { ...cached, installedVersion: installation.version, updateAvailable: false, canUpgrade: false };
      }
      return {
        ...cached,
        installedVersion: installation.version,
        updateAvailable: newer,
        canUpgrade: newer && automatic(id) && !cached.manualUpgrade,
      };
    }
    return cached;
  }
  function summarize(id) {
    const item = entry(id);
    const installation = inspections.get(id) || { status: 'unknown' };
    return {
      id, name: item.name, kind: item.kind, publisher: item.publisher, url: item.url,
      supported: supportsClient(item, platform, arch), automatic: automatic(id),
      added: data.members.includes(id), installation,
      update: currentUpdate(id, installation),
      launchError: data.launchErrors?.[id] || null,
      job: data.job?.client === id ? attachProgress(data.job) : null,
    };
  }
  async function readState() {
    if (!file) return;
    let saved;
    try { saved = JSON.parse(await readFile(file, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') return;
      throw new ProxyError('CLIENT_HUB_UNREADABLE', 500);
    }
    if (saved?.version !== 1 || !Array.isArray(saved.members) || saved.members.some(id => typeof id !== 'string')
      || new Set(saved.members).size !== saved.members.length) {
      throw new ProxyError('CLIENT_HUB_UNREADABLE', 500);
    }
    if (saved.job != null) {
      const { id, client, phase, version, code, connect, outcome, mode, previousVersion } = saved.job;
      if (!/^[\da-f-]{36}$/.test(id) || !byId.get(client)?.installer
        || !/^\d+(?:\.\d+)+$/.test(version) || (code && !/^[A-Z0-9_]+$/.test(code))
        || (mode && !['install', 'upgrade'].includes(mode))
        || (previousVersion && !/^\d+(?:\.\d+)+$/.test(previousVersion))
        || (outcome && !['saved', 'terminal', 'launch_failed', 'started', 'restarted', 'upgraded'].includes(outcome))
        || (!terminal.has(phase) && !['pending', 'downloading', 'verifying', 'installing', 'inspecting', 'configuring'].includes(phase))) {
        throw new ProxyError('CLIENT_HUB_UNREADABLE', 500);
      }
      saved.job = {
        id, client, phase, version, code, connect: connect === true, outcome,
        ...(mode ? { mode } : {}),
        ...(previousVersion ? { previousVersion } : {}),
      };
      if (!saved.launchErrors && outcome === 'launch_failed' && saved.members.includes(client)) {
        saved.launchErrors = { [client]: code || 'CLIENT_OPEN_FAILED' };
      }
    }
    if (saved.launchErrors != null && (typeof saved.launchErrors !== 'object' || Array.isArray(saved.launchErrors)
      || Object.entries(saved.launchErrors).some(([id, code]) =>
        !saved.members.includes(id) || typeof code !== 'string' || !/^[A-Z0-9_]+$/.test(code)))) {
      throw new ProxyError('CLIENT_HUB_UNREADABLE', 500);
    }
    return saved;
  }
  async function initialize(seed) {
    if (data) return;
    await serial(async () => {
      if (data) return;
      const saved = await readState();
      if (!saved) {
        const ids = await seed();
        await persist({ version: 1, members: [...new Set(ids.filter(id => byId.has(id)))], job: null });
        return;
      }
      if (active(saved.job)) {
        const result = await inspect(saved.job.client);
        saved.job = result.status === 'installed' && !saved.job.connect
          ? { ...saved.job, phase: 'completed' }
          : { ...saved.job, phase: 'failed', code: 'CLIENT_INSTALL_INTERRUPTED' };
        await persist(saved);
      } else data = saved;
    });
  }
  function members() {
    return data.members.filter(id => byId.has(id)).map(summarize);
  }
  // Keep the first observed managed configuration for this process, not the
  // most recent edit. A successful launch request alone is not a new process.
  function restartRequired(id, installation, settings) {
    const { running, startedAt, pid = null } = installation;
    if (!running || !Number.isFinite(startedAt)) return false;
    const digest = createHash('sha256').update(JSON.stringify(settings)).digest('hex');
    return serial(async () => {
      if (inspections.get(id) !== installation) return false;
      const baseline = data.restartBaselines?.[id];
      // Linux derives start time from whole seconds of elapsed time.
      const tolerance = platform === 'linux' && pid ? 1000 : 0;
      if (baseline?.pid === pid && Math.abs(baseline.startedAt - startedAt) <= tolerance) {
        return baseline.digest !== digest;
      }
      await persist({ ...data, restartBaselines: { ...data.restartBaselines, [id]: { pid, startedAt, digest } } });
      return false;
    });
  }
  function launchErrors(id, result) {
    const errors = { ...data.launchErrors };
    if (result?.outcome === 'launch_failed') errors[id] = result.code || 'CLIENT_OPEN_FAILED';
    else if (result?.outcome !== 'saved') delete errors[id];
    return errors;
  }
  function clearLaunchError(id) {
    return serial(async () => {
      if (data.launchErrors?.[id]) await persist({ ...data, launchErrors: launchErrors(id) });
    });
  }
  function membership(id, add, result) {
    entry(id);
    return serial(async () => {
      if (!add && data.job?.client === id && active(data.job)) throw new ProxyError('CLIENT_INSTALL_BUSY', 409);
      const errors = launchErrors(id, result);
      if (data.members.includes(id) !== add || errors[id] !== data.launchErrors?.[id]) {
        await persist({ ...data, launchErrors: errors,
          members: add ? [...new Set([...data.members, id])] : data.members.filter(item => item !== id),
          job: !add && data.job?.client === id ? null : data.job });
      }
      return members();
    });
  }
  async function plan(id) {
    if (!automatic(id)) throw new ProxyError('CLIENT_MANUAL_INSTALL_REQUIRED', 409);
    const result = await inspect(id);
    if (result.status !== 'missing' || result.manual) throw new ProxyError(result.code || 'CLIENT_NOT_MISSING', 409);
    return resolve(entry(id), platform, arch);
  }
  async function checkUpdate(id, { force = false } = {}) {
    const definition = entry(id);
    if (!supportsClient(definition, platform, arch)) return null;
    const cached = updates.get(id);
    if (!force && cached && Date.now() - Date.parse(cached.checkedAt) < UPDATE_CACHE_TTL_MS) {
      return currentUpdate(id, inspections.get(id));
    }
    if (updateChecks.has(id)) return updateChecks.get(id);
    const check = (async () => {
      const checkedAt = new Date().toISOString();
      const installation = inspections.get(id)?.status === 'installed' && !force
        ? inspections.get(id) : await inspect(id);
      if (!['installed', 'incompatible'].includes(installation.status) || !installation.version) {
        updates.delete(id);
        return null;
      }
      try {
        const release = await resolveLatest(definition, platform, arch);
        const latestVersion = release?.version || null;
        const newer = Boolean(latestVersion && (compareVersions(latestVersion, installation.version) ?? 0) > 0);
        const info = {
          checkedAt,
          installedVersion: installation.version,
          latestVersion,
          updateAvailable: newer,
          canUpgrade: newer && automatic(id) && !release?.manualUpgrade,
          manualUpgrade: Boolean(release?.manualUpgrade),
          url: definition.url,
          error: null,
        };
        updates.set(id, info);
        return info;
      } catch (error) {
        const code = error instanceof ProxyError ? error.code : 'CLIENT_UPDATE_CHECK_FAILED';
        const info = {
          checkedAt,
          installedVersion: installation.version,
          latestVersion: cached?.latestVersion ?? null,
          updateAvailable: Boolean(cached?.updateAvailable),
          canUpgrade: Boolean(cached?.canUpgrade),
          manualUpgrade: Boolean(cached?.manualUpgrade),
          url: definition.url,
          error: code,
        };
        updates.set(id, info);
        return info;
      }
    })();
    updateChecks.set(id, check);
    try { return await check; } finally { updateChecks.delete(id); }
  }
  async function checkUpdates({ force = false, clientId } = {}) {
    const targets = clientId ? [clientId] : data.members.filter(id => byId.has(id));
    const results = {};
    await Promise.all(targets.map(async id => {
      results[id] = await checkUpdate(id, { force });
    }));
    return { checkedAt: new Date().toISOString(), results };
  }
  async function upgradePlan(id) {
    const definition = entry(id);
    if (!automatic(id)) throw new ProxyError('CLIENT_MANUAL_INSTALL_REQUIRED', 409);
    const installed = await inspect(id);
    if (!['installed', 'incompatible'].includes(installed.status) || !installed.version) {
      throw new ProxyError(installed.code || 'CLIENT_NOT_INSTALLED', 409);
    }
    const release = await resolveLatest(definition, platform, arch);
    if (release?.manualUpgrade) throw new ProxyError('CLIENT_MANUAL_INSTALL_REQUIRED', 409);
    if (!release?.version || (compareVersions(release.version, installed.version) ?? 0) <= 0) {
      updates.set(id, {
        checkedAt: new Date().toISOString(),
        installedVersion: installed.version,
        latestVersion: release?.version || installed.version,
        updateAvailable: false,
        canUpgrade: false,
        manualUpgrade: false,
        url: definition.url,
        error: null,
      });
      throw new ProxyError('CLIENT_ALREADY_UP_TO_DATE', 409);
    }
    const running = definition.kind !== 'cli' && installed.running === true;
    const summary = {
      ...release,
      currentVersion: installed.version,
      running,
      requiresQuit: running,
    };
    upgradePreviews.set(id, { revision: release.revision, release, currentVersion: installed.version, running });
    return summary;
  }
  async function runUpgrade(job, release, controller, { wasRunning, quitApp, startApp }) {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(600000)]);
    const startedAt = Date.now();
    liveProgress = { jobId: job.id, startedAt, phaseStartedAt: startedAt, bytes: 0, totalBytes: null, percent: null, speedBps: 0, updatedAt: startedAt };
    let sampleBytes = 0;
    let sampleTime = startedAt;
    const progress = ({ bytes = 0, totalBytes = null } = {}) => {
      if (!liveProgress || liveProgress.jobId !== job.id) return;
      const now = Date.now();
      const dt = (now - sampleTime) / 1000;
      let speedBps = liveProgress.speedBps;
      if (dt >= 0.4) {
        speedBps = Math.max(0, Math.round((bytes - sampleBytes) / dt));
        sampleBytes = bytes;
        sampleTime = now;
      } else if (now > liveProgress.phaseStartedAt && bytes > 0 && speedBps === 0) {
        speedBps = Math.max(0, Math.round(bytes / ((now - liveProgress.phaseStartedAt) / 1000)));
      }
      const percent = totalBytes ? Math.min(100, Math.round((bytes / totalBytes) * 100)) : null;
      liveProgress = { ...liveProgress, bytes, totalBytes, percent, speedBps, updatedAt: now };
    };
    const phase = (name, code) => serial(async () => {
      if (!terminal.has(name)) signal.throwIfAborted();
      const now = Date.now();
      if (terminal.has(name)) liveProgress = null;
      else if (liveProgress?.jobId === job.id) {
        liveProgress = { jobId: job.id, startedAt, phaseStartedAt: now, bytes: 0, totalBytes: null, percent: null, speedBps: 0, updatedAt: now };
        sampleBytes = 0;
        sampleTime = now;
      }
      await persist({ ...data, job: { ...job, phase: name, code } });
    });
    try {
      if (wasRunning && quitApp) {
        await phase('installing');
        await quitApp();
      }
      await install({ entry: entry(job.client), plan: release, home, env, signal, phase, progress, upgrade: true });
      await phase('inspecting');
      const result = await inspect(job.client);
      if (result.status !== 'installed' || (result.version && result.version !== release.version)) {
        throw new ProxyError('CLIENT_INSTALL_NOT_VERIFIED', 409);
      }
      updates.set(job.client, {
        checkedAt: new Date().toISOString(),
        installedVersion: result.version || release.version,
        latestVersion: release.version,
        updateAvailable: false,
        canUpgrade: false,
        manualUpgrade: false,
        url: entry(job.client).url,
        error: null,
      });
      let outcome = 'upgraded';
      let code;
      if (wasRunning && startApp) {
        const started = await startApp();
        if (started?.outcome === 'launch_failed') {
          outcome = 'launch_failed';
          code = started.code;
        } else if (started?.outcome === 'started' || started?.outcome === 'restarted') {
          outcome = 'restarted';
        }
      }
      liveProgress = null;
      await serial(() => persist({
        ...data,
        launchErrors: launchErrors(job.client, { outcome, code }),
        job: { ...job, phase: 'completed', outcome, code },
      }));
    } catch (error) {
      const code = error instanceof ProxyError ? error.code
        : signal.aborted ? 'CLIENT_INSTALL_INTERRUPTED' : 'CLIENT_INSTALL_FAILED';
      await phase(controller.signal.aborted ? 'cancelled' : 'failed', code);
    }
  }
  async function run(job, release, controller, connect) {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(600000)]);
    const startedAt = Date.now();
    liveProgress = { jobId: job.id, startedAt, phaseStartedAt: startedAt, bytes: 0, totalBytes: null, percent: null, speedBps: 0, updatedAt: startedAt };
    let sampleBytes = 0;
    let sampleTime = startedAt;
    const progress = ({ bytes = 0, totalBytes = null } = {}) => {
      if (!liveProgress || liveProgress.jobId !== job.id) return;
      const now = Date.now();
      const dt = (now - sampleTime) / 1000;
      let speedBps = liveProgress.speedBps;
      if (dt >= 0.4) {
        speedBps = Math.max(0, Math.round((bytes - sampleBytes) / dt));
        sampleBytes = bytes;
        sampleTime = now;
      } else if (now > liveProgress.phaseStartedAt && bytes > 0 && speedBps === 0) {
        speedBps = Math.max(0, Math.round(bytes / ((now - liveProgress.phaseStartedAt) / 1000)));
      }
      const percent = totalBytes ? Math.min(100, Math.round((bytes / totalBytes) * 100)) : null;
      liveProgress = { ...liveProgress, bytes, totalBytes, percent, speedBps, updatedAt: now };
    };
    const phase = (name, code) => serial(async () => {
      if (!terminal.has(name)) signal.throwIfAborted();
      if (name === 'installing' && release.interactive) {
        const current = await inspect(job.client);
        if (current.status !== 'missing') throw new ProxyError(current.code || 'CLIENT_STATE_CHANGED', 409);
        signal.throwIfAborted();
      }
      const now = Date.now();
      if (terminal.has(name)) liveProgress = null;
      else if (liveProgress?.jobId === job.id) {
        liveProgress = { jobId: job.id, startedAt, phaseStartedAt: now, bytes: 0, totalBytes: null, percent: null, speedBps: 0, updatedAt: now };
        sampleBytes = 0;
        sampleTime = now;
      }
      await persist({ ...data, job: { ...job, phase: name, code } });
    });
    try {
      await install({ entry: entry(job.client), plan: release, home, env, signal, phase, progress });
      await phase('inspecting');
      const result = await inspect(job.client);
      if (result.status !== 'installed' || ((release.interactive || result.version) && result.version !== release.version)) {
        throw new ProxyError('CLIENT_INSTALL_NOT_VERIFIED', 409);
      }
      if (result.running && !release.interactive) throw new ProxyError('CLIENT_RESTART_CONFIRMATION_REQUIRED', 409);
      if (!connect) return await phase('completed');
      await phase('configuring');
      const { outcome, code } = await connect(result);
      liveProgress = null;
      await serial(() => persist({
        ...data, members: [...new Set([...data.members, job.client])],
        launchErrors: launchErrors(job.client, { outcome, code }),
        job: { ...job, phase: 'completed', outcome, code },
      }));
    } catch (error) {
      const code = error instanceof ProxyError ? error.code
        : signal.aborted ? 'CLIENT_INSTALL_INTERRUPTED' : 'CLIENT_INSTALL_FAILED';
      await phase(controller.signal.aborted ? 'cancelled' : 'failed', code);
    }
  }
  return {
    initialize, members, membership, clearLaunchError, restartRequired, checkUpdates, upgradePlan,
    async validateState() { await readState(); },
    currentJob: () => attachProgress(data?.job),
    catalog({ q = '', kind = '', cursor = '0', all = 'false' }) {
      if (!/^\d{1,8}$/.test(cursor) || q.length > 128) throw new ProxyError('INVALID_CLIENT_QUERY', 400);
      const query = q.trim().toLowerCase();
      const added = new Set(data.members);
      const found = registry.filter(item => (all === 'true' || supportsClient(item, platform, arch))
        && (!kind || kind === item.kind)
        && [item.name, item.publisher, item.id, ...(item.aliases || [])].some(text => text.toLowerCase().includes(query)))
        .sort((a, b) => Number(added.has(a.id)) - Number(added.has(b.id)));
      const start = Number(cursor);
      return { entries: found.slice(start, start + 24).map(item => summarize(item.id)),
        next: start + 24 < found.length ? String(start + 24) : null, total: found.length };
    },
    async inspect(id) {
      await inspect(id);
      return summarize(id);
    },
    async runClient(id, action, launchSaved, verifyDesktop) {
      const item = entry(id);
      if (!data.members.includes(id)) throw new ProxyError('INVALID_CLIENT', 400);
      if (launching.has(id) || (active(data.job) && data.job.client === id)) throw new ProxyError('CLIENT_BUSY', 409);
      launching.add(id);
      try {
        const installed = await inspect(id);
        const issue = lifecycleIssue(installed, action);
        if (issue) throw new ProxyError(issue, 409);
        const expected = item.kind === 'cli' ? 'session' : installed.running ? 'open' : 'start';
        if (installed.status !== 'installed' || action !== expected || !data.members.includes(id)) {
          throw new ProxyError('CLIENT_STATE_CHANGED', 409);
        }
        let result;
        if (id.startsWith('antigravity-') && action !== 'open') {
          result = await launchSaved(id.slice('antigravity-'.length));
        } else if (id === 'codex-cli') {
          await verifyDesktop(id);
          await openSession({ directory, home, platform, env });
          result = { outcome: 'terminal' };
        } else if (id === 'claude-code') {
          await verifyDesktop(id);
          await openClaudeSession({ directory, home, platform, env });
          result = { outcome: 'terminal' };
        } else {
          let latest = installed;
          if (action === 'start') {
            await verifyDesktop(id);
            if (!data.members.includes(id)) throw new ProxyError('CLIENT_STATE_CHANGED', 409);
            if (Date.now() - Date.parse(installed.checkedAt) > 3000) {
              latest = await inspect(id);
              if (!data.members.includes(id) || lifecycleIssue(latest, action)
                || !sameDesktopState(installed, latest)) throw new ProxyError('CLIENT_STATE_CHANGED', 409);
            }
          }
          await open(item, { home, platform, env, running: latest.running, expected: latest, verified: true });
          result = { outcome: latest.running ? 'opened' : 'started' };
        }
        await clearLaunchError(id);
        return result;
      } finally {
        launching.delete(id);
      }
    },
    async plan(id) {
      const release = await plan(id);
      previews.set(id, release.revision);
      return release;
    },
    async start({ client, revision, confirm }, connect) {
      if (confirm !== true || !revision) throw new ProxyError('CLIENT_INSTALL_CONFIRMATION_REQUIRED', 409);
      if (!automatic(client)) throw new ProxyError('CLIENT_MANUAL_INSTALL_REQUIRED', 409);
      if (active(data.job)) {
        if (client !== data.job.client || connect) throw new ProxyError('CLIENT_INSTALL_BUSY', 409);
        return data.job;
      }
      if (revision !== previews.get(client)) throw new ProxyError('CLIENT_RELEASE_CHANGED', 409);
      const release = await plan(client);
      if (release.revision !== revision) throw new ProxyError('CLIENT_RELEASE_CHANGED', 409);
      return serial(async () => {
        if (active(data.job)) {
          if (client !== data.job.client || connect) throw new ProxyError('CLIENT_INSTALL_BUSY', 409);
          return data.job;
        }
        if (previews.get(client) !== revision) throw new ProxyError('CLIENT_RELEASE_CHANGED', 409);
        previews.delete(client);
        const job = { id: randomUUID(), client, phase: 'pending', version: release.version, connect: Boolean(connect) };
        await persist({ ...data, job });
        cancel = new AbortController();
        task = run(job, release, cancel, connect).catch(() => {
          data.job = { ...job, phase: 'failed', code: 'CLIENT_STATE_WRITE_FAILED' };
          process.stderr.write('CLIENT_STATE_WRITE_FAILED\n');
        });
        return job;
      });
    },
    async startUpgrade({ client, revision, confirm, restart = false }, lifecycle = {}) {
      if (confirm !== true || !revision) throw new ProxyError('CLIENT_INSTALL_CONFIRMATION_REQUIRED', 409);
      if (!automatic(client)) throw new ProxyError('CLIENT_MANUAL_INSTALL_REQUIRED', 409);
      if (active(data.job)) throw new ProxyError('CLIENT_INSTALL_BUSY', 409);
      const cached = upgradePreviews.get(client);
      if (!cached || cached.revision !== revision) throw new ProxyError('CLIENT_RELEASE_CHANGED', 409);
      const current = await inspect(client);
      if (!['installed', 'incompatible'].includes(current.status) || current.version !== cached.currentVersion) {
        throw new ProxyError('CLIENT_STATE_CHANGED', 409);
      }
      const running = entry(client).kind !== 'cli' && current.running === true;
      if (running && restart !== true) throw new ProxyError('CLIENT_RESTART_CONFIRMATION_REQUIRED', 409);
      return serial(async () => {
        if (active(data.job)) throw new ProxyError('CLIENT_INSTALL_BUSY', 409);
        if (upgradePreviews.get(client)?.revision !== revision) throw new ProxyError('CLIENT_RELEASE_CHANGED', 409);
        upgradePreviews.delete(client);
        const job = {
          id: randomUUID(), client, phase: 'pending', version: cached.release.version,
          previousVersion: cached.currentVersion, mode: 'upgrade', connect: false,
        };
        await persist({ ...data, job });
        cancel = new AbortController();
        task = runUpgrade(job, cached.release, cancel, {
          wasRunning: running,
          quitApp: lifecycle.quitApp,
          startApp: lifecycle.startApp,
        }).catch(() => {
          data.job = { ...job, phase: 'failed', code: 'CLIENT_STATE_WRITE_FAILED' };
          process.stderr.write('CLIENT_STATE_WRITE_FAILED\n');
        });
        return job;
      });
    },
    job(id, abort = false) {
      if (data.job?.id !== id) throw new ProxyError('CLIENT_JOB_NOT_FOUND', 404);
      if (abort && active(data.job)) {
        if (['installing', 'inspecting', 'configuring'].includes(data.job.phase)) throw new ProxyError('CLIENT_INSTALL_BUSY', 409);
        cancel.abort();
      }
      return attachProgress(data.job);
    },
    async close() {
      if (active(data?.job) && !['installing', 'inspecting', 'configuring'].includes(data.job.phase)) cancel?.abort();
      await task;
      await queue;
    },
  };
}
import { lifecycleIssue, sameDesktopState } from './admin/modules/lifecycle.js';
