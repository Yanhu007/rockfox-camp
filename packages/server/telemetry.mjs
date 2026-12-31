import { randomUUID } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ProxyError, writePrivate } from '../../state.mjs';
import { CLI_PACKAGE } from '../bootstrap/payload.mjs';
import { compareVersion, isProductionVersion } from '../contracts/version.mjs';
import {
  CAMP_PRODUCT, DAY_MS, REPORT_DAYS, RETENTION_DAYS, campTargets, inReportWindow, isDailyReport, isDay,
  monthStart, supportsTarget, utcDay, weekStart,
} from '../contracts/telemetry.mjs';

const endpoint = 'https://telemetry.rockfoxai.com/v1/daily';
// Set only in the staged release, before the shared payload digest is computed.
const releaseEnabled = false;
const maxAttempts = 36;
const platforms = { darwin: 'macos', win32: 'windows', linux: 'linux' };

export function telemetryRelease(pkg, env) {
  return releaseEnabled && pkg.name === CLI_PACKAGE && !pkg.private
    && typeof pkg.camp?.revision === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(pkg.camp.revision)
    && isProductionVersion(pkg.version)
    && !env.CI && !env.GITHUB_ACTIONS && !env.NODE_TEST_CONTEXT && !env.CAMP_TEST_NO_UPDATES;
}

function validState(data) {
  if (data?.format !== 1 || typeof data.enabled !== 'boolean'
    || !['new', 'existing', 'unknown', 'none'].includes(data.activation)
    || !(data.lastDay === null || isDay(data.lastDay))
    || !(data.firstDay === null || (isDay(data.firstDay) && data.firstDay <= data.lastDay))
    || typeof data.confirmed !== 'boolean' || (data.confirmed && !data.firstDay)
    || !data.versions || typeof data.versions !== 'object' || Array.isArray(data.versions)
    || !Object.entries(data.versions).every(([entry, version]) => Object.hasOwn(campTargets, entry)
      && isProductionVersion(version) && version.length <= 32)
    || !Array.isArray(data.queue) || data.queue.length > REPORT_DAYS || (!data.enabled && data.queue.length)) return false;
  return data.queue.every(({ report, attempts, due }, i) =>
    Number.isInteger(attempts) && attempts >= 0 && attempts < maxAttempts && Number.isSafeInteger(due)
    && isDailyReport(report) && report.product_id === CAMP_PRODUCT && supportsTarget(campTargets, report)
    && report.day <= data.lastDay && (!i || report.day > data.queue[i - 1].report.day));
}

async function load(file, directory) {
  let info;
  try { info = await lstat(file); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // The Server already owns the directory lock, but has not initialized the gateway yet.
    const names = await readdir(directory);
    return {
      format: 1, enabled: true, activation: !names.length ? 'new' : names.includes('proxy.key') ? 'existing' : 'unknown',
      firstDay: null, confirmed: false, lastDay: null, versions: {}, queue: [],
    };
  }
  if (!info.isFile() || info.size > 32_768) throw new ProxyError('TELEMETRY_STATE_UNREADABLE', 500);
  const data = JSON.parse(await readFile(file, 'utf8'));
  if (!validState(data)) throw new ProxyError('TELEMETRY_STATE_UNREADABLE', 500);
  return data;
}

function addActivity(state, { entry, version, platform, arch }, now, random) {
  const day = utcDay(now);
  if (!state.enabled || (state.lastDay && state.lastDay > day)) return;
  const prior = state.versions[entry];
  if (state.lastDay === day && prior === version) return;
  const versions = { ...state.versions, [entry]: version };
  if (state.lastDay === day) return { ...state, versions };
  const firstDay = state.activation === 'new' ? day : state.firstDay;
  const age = firstDay ? (Date.parse(day) - Date.parse(firstDay)) / DAY_MS : null;
  const report = {
    product_id: CAMP_PRODUCT, report_id: randomUUID(), day, platform, arch, entry, version,
    activation: state.activation,
    first_in_week: !state.lastDay || state.lastDay < weekStart(day),
    first_in_month: !state.lastDay || state.lastDay < monthStart(day),
    retention_day: RETENTION_DAYS.includes(age) ? age : null,
    version_change: !prior ? null : prior === version ? 'same' : compareVersion(version, prior) > 0 ? 'up' : 'down',
  };
  const queue = state.queue.filter(item => inReportWindow(item.report.day, day));
  const due = state.lastDay ? now + Math.floor(random() * 300_000) : 0;
  queue.push({ report, attempts: 0, due });
  // Keep the activation acknowledgement until the final retention report can no longer be retried.
  const expired = age >= RETENTION_DAYS.at(-1) + REPORT_DAYS;
  return {
    ...state, lastDay: day, activation: 'none', firstDay: expired ? null : firstDay,
    confirmed: state.confirmed && !expired, versions, queue,
  };
}

export async function openTelemetry({ directory, platform, fetchImpl, now = Date.now, random = Math.random }) {
  const file = join(directory, 'telemetry.json');
  let data;
  let fault;
  let deliveryIssue;
  let started = false;
  let closed = false;
  let timer;
  let sending;
  let writes = Promise.resolve();

  function cancelDelivery() {
    clearTimeout(timer);
    sending?.abort();
    sending = undefined;
  }

  function pause(code) {
    fault = code;
    cancelDelivery();
    process.stderr.write(`${code}: basic statistics paused.\n`);
  }
  try { data = await load(file, directory); }
  catch { pause('TELEMETRY_STATE_UNREADABLE'); }

  function status() {
    const available = started && !closed && !fault;
    return { available, enabled: available && data.enabled, issue: fault ?? deliveryIssue ?? null };
  }

  function schedule() {
    clearTimeout(timer);
    if (!status().enabled || sending || !data.queue.length) return;
    const wait = Math.max(0, Math.min(data.queue[0].due - now(), DAY_MS));
    timer = setTimeout(() => void deliver(), wait);
    timer.unref();
  }

  // Serialize only private writes. A slow receiver must never hold the privacy switch or shutdown.
  function update(change) {
    const result = writes.then(async () => {
      if (fault || closed) throw new ProxyError(fault ?? 'TELEMETRY_UNAVAILABLE', 503);
      const next = change(data);
      if (next) {
        try {
          if (!validState(next)) throw new ProxyError('TELEMETRY_STATE_INVALID', 500);
          await writePrivate(file, JSON.stringify(next));
        } catch {
          pause('TELEMETRY_STATE_WRITE_FAILED');
          throw new ProxyError(fault, 500);
        }
        data = next;
      }
      schedule();
      return status();
    });
    writes = result.catch(() => {}); // Caller receives the error; later operations check the paused state.
    return result;
  }

  async function deliver() {
    if (!status().enabled || sending || !data.queue.length) return;
    const controller = new AbortController();
    sending = controller;
    try {
      await sendFirst(data.queue[0], controller);
    } catch (error) {
      if (!closed && !fault) pause(error.code || 'TELEMETRY_STATE_WRITE_FAILED');
    } finally {
      // A cancelled delivery must not reschedule the old queue while opt-out is being persisted.
      if (sending === controller) {
        sending = undefined;
        schedule();
      }
    }
  }

  async function sendFirst(item, controller) {
    // Reserve before I/O: shutdown can abort fetch without ever seeing its response.
    const attempts = item.attempts + 1;
    const final = attempts === maxAttempts;
    let attempt;
    await update(current => {
      if (current.queue[0] !== item || controller.signal.aborted) return;
      const interval = Math.min(60_000 * 2 ** item.attempts, 6 * 3600_000);
      attempt = { ...item, attempts, due: now() + Math.floor(interval * (1 + random() / 4)) };
      const queue = current.queue.slice(1);
      if (!final) queue.unshift(attempt);
      return { ...current, queue };
    });
    if (!attempt || controller.signal.aborted) return;
    let outcome = 'expired';
    try {
      if (inReportWindow(item.report.day, utcDay(now()))) {
        const report = data.confirmed ? item.report : { ...item.report, retention_day: null };
        const response = await fetchImpl(endpoint, {
          method: 'POST', redirect: 'error', credentials: 'omit', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(report), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        });
        await response.body?.cancel();
        outcome = response.status === 204 ? 'accepted'
          : response.status === 408 || response.status === 429 || response.status >= 500 ? 'retry' : 'rejected';
      }
    } catch {
      outcome = 'retry';
    }
    if (controller.signal.aborted) return;
    await update(current => {
      if (controller.signal.aborted || (!final && current.queue[0] !== attempt)) return;
      if (outcome === 'retry' && !final) {
        deliveryIssue = 'TELEMETRY_RETRY';
        return;
      }
      deliveryIssue = outcome === 'accepted' ? null : 'TELEMETRY_DROPPED';
      const queue = final ? current.queue : current.queue.slice(1);
      const confirmed = current.confirmed || (outcome === 'accepted' && item.report.activation === 'new');
      return { ...current, confirmed, queue };
    });
  }

  return {
    status,
    start() {
      if (started || closed || fault) return;
      started = true;
      // Persist the initial classification even if the first launch was automatic.
      void update(current => ({
        ...current, queue: current.queue.filter(item => inReportWindow(item.report.day, utcDay(now()))),
      }));
    },
    activity(entry, version, arch) {
      const source = { entry, version, platform: platforms[platform], arch };
      if (!supportsTarget(campTargets, source) || !isProductionVersion(version) || version.length > 32) {
        throw new ProxyError('INVALID_OPERATION_INPUT', 400);
      }
      const receivedAt = now();
      return update(current => addActivity(current, source, receivedAt, random));
    },
    setEnabled(enabled) {
      return update(current => {
        if (current.enabled === enabled) return;
        if (enabled) return { ...current, enabled };
        cancelDelivery();
        deliveryIssue = undefined;
        return { ...current, enabled, activation: 'none', firstDay: null, confirmed: false, versions: {}, queue: [] };
      });
    },
    close() {
      closed = true;
      cancelDelivery();
      return writes;
    },
  };
}
