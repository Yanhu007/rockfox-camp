import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CLIENT_REGISTRY, detectClient, openCodexCliSession, openDesktop, supportsClient } from './clientRegistry.mjs';
import { installClient, resolveClientRelease } from './clientInstaller.mjs';
import { ProxyError, writePrivate } from './state.mjs';

const terminal = new Set(['completed', 'failed', 'cancelled']);
const active = job => job && !terminal.has(job.phase);

export function createClientManager({
  directory, home, platform, env, arch = process.arch, registry = CLIENT_REGISTRY,
  detect = detectClient, resolve = resolveClientRelease, install = installClient, open = openDesktop,
  openSession = openCodexCliSession,
}) {
  const byId = new Map(registry.map(entry => [entry.id, entry]));
  const file = directory && join(directory, 'client-hub.json');
  const inspections = new Map();
  const probes = new Map();
  const launching = new Set();
  let data;
  let queue = Promise.resolve();
  let task;
  let cancel;
  let liveProgress = null;
  const previews = new Map();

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
      && ((id === 'codex-cli' && supportsClient(entry(id), platform, arch))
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
  function summarize(id) {
    const item = entry(id);
    return {
      id, name: item.name, kind: item.kind, publisher: item.publisher, url: item.url,
      supported: supportsClient(item, platform, arch), automatic: automatic(id),
      added: data.members.includes(id), installation: inspections.get(id) || { status: 'unknown' },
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
      const { id, client, phase, version, code, connect, outcome } = saved.job;
      if (!/^[\da-f-]{36}$/.test(id) || !byId.get(client)?.installer
        || !/^\d+\.\d+\.\d+$/.test(version) || (code && !/^[A-Z0-9_]+$/.test(code))
        || (outcome && !['saved', 'terminal', 'launch_failed', 'started', 'restarted'].includes(outcome))
        || (!terminal.has(phase) && !['pending', 'downloading', 'verifying', 'installing', 'inspecting', 'configuring'].includes(phase))) {
        throw new ProxyError('CLIENT_HUB_UNREADABLE', 500);
      }
      saved.job = { id, client, phase, version, code, connect: connect === true, outcome };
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
    initialize, members, membership, clearLaunchError, restartRequired,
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
