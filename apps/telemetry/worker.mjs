import {
  CAMP_PRODUCT, REPORT_DAYS, campTargets, inReportWindow, isDailyReport, shiftDay, supportsTarget, utcDay,
} from '../../packages/contracts/telemetry.mjs';
import { serveReports } from './reports.mjs';

const products = new Map([
  [CAMP_PRODUCT, { name: 'Rockfox Camp', protocol: 'v1', targets: campTargets, dailyLimit: 10_000 }],
]);

const maxBytes = 1024;
const empty = status => new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });

async function readReport(request) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return empty(415);
  if (Number(request.headers.get('content-length')) > maxBytes) return empty(413);
  if (!request.body) return empty(400);
  const buffer = new Uint8Array(maxBytes);
  let size = 0;
  for await (const chunk of request.body) {
    if (size + chunk.length > maxBytes) return empty(413);
    buffer.set(chunk, size);
    size += chunk.length;
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size)));
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) return empty(400);
    throw error;
  }
}

// SQL identifiers come only from the fixed calls below. All values, including product IDs, are bound.
function counters(db, table, keys, values, limit) {
  const columns = [...Object.keys(keys), ...Object.keys(values)];
  const updates = Object.keys(values).map(name => {
    // Exceeding the cap must abort the entire batch, not commit a receipt without the counts.
    if (limit && name === 'active') return 'active = CASE WHEN active < ? THEN active + 1 END';
    return `${name} = ${name} + excluded.${name}`;
  });
  return db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})
    ON CONFLICT (${Object.keys(keys).join(', ')}) DO UPDATE SET ${updates.join(', ')}`)
    .bind(...Object.values(keys), ...Object.values(values), ...(limit ? [limit] : []));
}

async function record(db, report, limit) {
  const { product_id, day, report_id, platform, arch, entry, version, activation, retention_day, version_change } = report;
  const key = { product_id, day };
  const activity = {
    active: 1, activated: Number(activation === 'new'),
    week_first: Number(report.first_in_week), month_first: Number(report.first_in_month),
  };
  const changes = {
    comparable: Number(version_change !== null),
    upgrades: Number(version_change === 'up'), downgrades: Number(version_change === 'down'),
  };
  try {
    await db.batch([
      db.prepare('INSERT INTO report_receipts (product_id, day, report_id) VALUES (?, ?, ?)')
        .bind(product_id, day, report_id),
      counters(db, 'product_daily', key, {
        ...activity, existing: Number(activation === 'existing'), unknown: Number(activation === 'unknown'),
        retained_1: Number(retention_day === 1), retained_7: Number(retention_day === 7),
        retained_30: Number(retention_day === 30), ...changes,
      }, limit),
      counters(db, 'platform_daily', { ...key, platform, arch }, activity),
      counters(db, 'entry_daily', { ...key, entry, version }, { active: 1, ...changes }),
    ]);
  } catch (error) {
    // A conflict or a lost reply is a success only if this exact transaction committed.
    const result = await db.prepare(`SELECT
      EXISTS (SELECT 1 FROM report_receipts WHERE product_id = ? AND day = ? AND report_id = ?) AS received,
      (SELECT active FROM product_daily WHERE product_id = ? AND day = ?) AS active`)
      .bind(product_id, day, report_id, product_id, day).first();
    if (result.received) return empty(204);
    if (result.active >= limit) return empty(429);
    throw error;
  }
  return empty(204);
}

async function ingest(request, env, registry, now) {
  const url = new URL(request.url);
  if (url.pathname !== '/v1/daily' || url.search) return empty(404);
  if (request.method !== 'POST') return empty(405);
  const row = await readReport(request);
  if (row instanceof Response) return row;
  if (!isDailyReport(row) || !inReportWindow(row.day, utcDay(now()))) return empty(400);
  const product = registry.get(row.product_id);
  if (!product || product.protocol !== 'v1' || !supportsTarget(product.targets, row)) return empty(400);
  const releases = env.RELEASES?.[row.product_id];
  if (!releases) return empty(403);
  const builds = releases[row.version]?.[row.entry];
  if (!Array.isArray(builds) || !builds.includes(`${row.platform}-${row.arch}`)) return empty(400);
  const { success } = await env.LIMITER.limit({ key: row.product_id });
  if (!success) return empty(429);
  // A delayed request must not recreate a receipt removed by the UTC cleanup.
  if (!inReportWindow(row.day, utcDay(now()))) return empty(400);
  return record(env.DB, row, product.dailyLimit);
}

export function createWorker(registry = products, now = Date.now) {
  return {
    async fetch(request, env) {
      try {
        const url = new URL(request.url);
        if (url.protocol !== 'https:' && !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) return empty(403);
        if (env.ROLE === 'ingest') return await ingest(request, env, registry, now);
        if (env.ROLE === 'reports') return await serveReports(request, env, registry, utcDay(now()));
        return empty(503);
      } catch {
        // Do not emit request bodies, headers, database errors or credentials into Workers Logs.
        return empty(503);
      }
    },
    async scheduled(_event, env) {
      if (env.ROLE !== 'ingest') return;
      const first = shiftDay(utcDay(now()), 1 - REPORT_DAYS);
      for (const product of registry.keys()) {
        await env.DB.prepare('DELETE FROM report_receipts WHERE product_id = ? AND day < ?')
          .bind(product, first).run();
      }
    },
  };
}

export default createWorker();
