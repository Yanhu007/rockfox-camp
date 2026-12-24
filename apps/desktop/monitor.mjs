import { setTimeout as delay } from 'node:timers/promises';
import { jobSummary } from '../../admin/modules/clientHub.js';
import { serviceStatus } from '../../packages/bootstrap/service.mjs';
import { callCamp } from '../../packages/control-client/index.mjs';
import { ProxyError } from '../../state.mjs';

// This control client has no listener. Its lifetime is bounded by the native parent's stdin pipe.
const controller = new AbortController();
const { signal } = controller;
process.stdin.once('end', () => controller.abort()).resume();
process.stdout.on('error', error => {
  if (error.code !== 'EPIPE') throw error;
  controller.abort();
});

let lastMembers;
let nextCheck = 0;
let checking;
let previous;
async function snapshot() {
  const { status, instanceId, operations, version } = await serviceStatus({ signal });
  if (status !== 'running') return { status };
  if (!operations.includes('clients.shortcuts')) return { status: 'upgrade', instanceId };
  let summary;
  try {
    summary = await callCamp('clients.shortcuts', {}, { signal, timeout: 5000 });
  } catch (error) {
    if (!(error instanceof ProxyError) || signal.aborted) throw error;
    return { status: 'menu_error', instanceId, code: error.code };
  }
  const { members, job, authorizationRequired } = summary;
  const key = JSON.stringify([instanceId, members.map(member => member.id)]);
  if (!checking && members.length && (key !== lastMembers || Date.now() >= nextCheck)) {
    nextCheck = Date.now() + 60_000;
    lastMembers = key;
    // Only recheck added clients. Slow OS detection must not block task progress or opening the menu.
    checking = callCamp('clients.shortcuts', { refresh: true }, { signal }).catch(error => {
      if (!signal.aborted) process.stderr.write(`CAMP_SHORTCUT_REFRESH_FAILED: ${error.code}\n`);
    }).finally(() => { checking = null; });
  }
  const progress = job && jobSummary(job);
  return {
    status, instanceId, version, members, authorizationRequired,
    job: job && { id: job.id, label: progress.label, active: progress.active, phase: job.phase,
      failed: job.phase === 'failed' || job.outcome === 'launch_failed' },
  };
}

while (!signal.aborted) {
  let state;
  try { state = await snapshot(); }
  catch (error) {
    if (signal.aborted) break;
    if (!(error instanceof ProxyError)) throw error;
    state = { status: 'unavailable', code: error.code };
  }
  const line = JSON.stringify(state);
  if (previous !== line) process.stdout.write(`${line}\n`);
  previous = line;
  try { await delay(state.job?.active || checking ? 750 : 3000, undefined, { signal }); }
  catch (error) { if (!signal.aborted) throw error; }
}
