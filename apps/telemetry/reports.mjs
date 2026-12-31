import { timingSafeEqual } from 'node:crypto';
import { RETENTION_DAYS, inReportWindow, isDay, monthStart, shiftDay, weekStart } from '../../packages/contracts/telemetry.mjs';

const headers = {
  'Cache-Control': 'private, no-store',
  Vary: 'Authorization',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

function reader(request, secret) {
  const auth = request.headers.get('authorization');
  if (!auth?.startsWith('Basic ') || auth.length > 1024) return null;
  let credentials;
  try { credentials = atob(auth.slice(6)); }
  catch (error) {
    if (error.name === 'InvalidCharacterError') return null;
    throw error;
  }
  const colon = credentials.indexOf(':');
  if (colon < 1) return null;
  const readers = JSON.parse(secret);
  const name = credentials.slice(0, colon);
  if (!Object.hasOwn(readers, name)) return null;
  const { password, products } = readers[name];
  if (typeof password !== 'string' || password.length < 32 || !Array.isArray(products)) return null;
  const encoder = new TextEncoder();
  const supplied = encoder.encode(credentials.slice(colon + 1));
  const expected = encoder.encode(password);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected) ? products : null;
}

function rate(count, total) {
  if (count == null || !(total > 0) || count > total) return null;
  const rounded = Math.round(count * 1000 / total) / 10;
  return count > 0 && rounded === 0 ? Number((count * 100 / total).toPrecision(2)) : rounded;
}

async function summary(db, id, product, day, today) {
  const week = weekStart(day);
  const month = monthStart(day);
  const [history, cumulative, platforms, versions] = await db.batch([
    db.prepare(`SELECT day, active, activated, existing, unknown, week_first, month_first, retained_1, retained_7,
      retained_30, comparable, upgrades, downgrades
      FROM product_daily WHERE product_id = ? AND day BETWEEN ? AND ? ORDER BY day DESC`)
      .bind(id, shiftDay(day, -30), day),
    db.prepare('SELECT SUM(activated) AS total FROM product_daily WHERE product_id = ? AND day <= ?').bind(id, day),
    db.prepare(`SELECT platform, arch,
        SUM(CASE WHEN day = ? THEN active ELSE 0 END) AS active,
        SUM(CASE WHEN day = ? THEN activated ELSE 0 END) AS activated,
        SUM(CASE WHEN day >= ? THEN week_first ELSE 0 END) AS weekly,
        SUM(CASE WHEN day >= ? THEN month_first ELSE 0 END) AS monthly
      FROM platform_daily WHERE product_id = ? AND day BETWEEN ? AND ?
      GROUP BY platform, arch ORDER BY active DESC, platform, arch`)
      .bind(day, day, week, month, id, week < month ? week : month, day),
    db.prepare(`SELECT entry, version, active, comparable, upgrades, downgrades FROM entry_daily
      WHERE product_id = ? AND day = ? ORDER BY active DESC, entry, version`).bind(id, day),
  ]);
  const rows = history.results;
  const current = rows.find(row => row.day === day);
  const sum = (since, field) => {
    const period = rows.filter(row => row.day >= since);
    return period.length ? period.reduce((total, row) => total + row[field], 0) : null;
  };
  const retention = RETENTION_DAYS.map(offset => {
    const cohort = shiftDay(day, -offset);
    const base = rows.find(row => row.day === cohort);
    const returned = current?.[`retained_${offset}`] ?? null;
    const incomplete = (day === today && returned === 0)
      || current?.active >= product.dailyLimit || base?.active >= product.dailyLimit;
    return { cohort, offset, activated: base?.activated ?? null, returned,
      percent: incomplete ? null : rate(returned, base?.activated) };
  });
  return {
    product_id: id, name: product.name, day, provisional: inReportWindow(day, today),
    daily: current ?? null, weekly: sum(week, 'week_first'), monthly: sum(month, 'month_first'),
    cumulative: cumulative.results[0].total, upgradePercent: rate(current?.upgrades, current?.comparable),
    platforms: platforms.results.map(row => ({ ...row, percent: rate(row.active, current?.active) })),
    versions: versions.results, retention, history: rows,
    dailyLimit: product.dailyLimit, warning: current?.active >= product.dailyLimit * 0.7,
  };
}

const escape = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const display = value => value == null ? '—' : typeof value === 'number' ? value.toLocaleString('zh-CN') : escape(value);
const percent = value => value == null ? '—' : `${value}%`;

function table(title, columns, rows) {
  return `<section><h2>${title}</h2>${rows.length ? `<div class="scroll"><table><thead><tr>${
    columns.map(column => `<th scope="col">${column}</th>`).join('')
  }</tr></thead><tbody>${rows.map(row => `<tr>${row.map(value => `<td>${display(value)}</td>`).join('')}</tr>`).join('')}
  </tbody></table></div>` : '<p>尚无报告</p>'}</section>`;
}

function dashboard(products, data, today) {
  const nav = products.map(([id, product]) =>
    `<a href="/${id}" ${data?.product_id === id ? 'aria-current="page"' : ''}>${escape(product.name)}</a>`).join('');
  const daily = data?.daily;
  const cards = data && [['日活', daily?.active], ['本周活跃', data.weekly], ['本月活跃', data.monthly],
    ['新增激活', daily?.activated], ['累计激活', data.cumulative], ['观察到的升级率', percent(data.upgradePercent)]];
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>产品统计 · Rockfox</title><style>
  body{margin:0 auto;max-width:1120px;background:#f6f6f2;color:#20332f;font:14px/1.6 system-ui,sans-serif;padding:24px}
  nav,form{display:flex;gap:16px;align-items:center;flex-wrap:wrap}nav{padding-bottom:16px;border-bottom:1px solid #d5dcd7}
  nav strong{font-size:18px;margin-right:auto}a{color:#903614}a[aria-current]{font-weight:bold}
  .cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:12px;margin-top:24px}
  section,.cards div{background:white;border:1px solid #dfe4df;border-radius:12px;padding:16px}
  section{margin-top:16px}h2{font-size:16px;margin:0 0 10px}.cards b{display:block;font-size:25px}
  p{color:#53635e}.scroll{overflow:auto}table{width:100%;border-collapse:collapse;white-space:nowrap}
  td,th{padding:8px 12px;text-align:right;border-bottom:1px solid #ebede9;font-variant-numeric:tabular-nums}
  th{background:#f6f6f2}td:first-child,th:first-child{text-align:left}
  input,button{padding:6px 10px;border:1px solid #98a5a0;border-radius:6px;background:white;color:inherit;font:inherit}
  button{background:#234b40;color:white;cursor:pointer}.warning{color:#91360a}</style>
  <nav><strong>Rockfox · 产品统计</strong>${nav}</nav><main>${!data ? '<h1>选择产品</h1>' : `
  <h1>${escape(data.name)}</h1><form><label>统计日（UTC） <input type="date" name="day" max="${today}" value="${data.day}"></label>
  <button>查看</button><a href="/${data.product_id}.json?day=${data.day}">导出汇总 JSON</a></form>
  <p>按安装实例统计，不是人数。周一开始的自然周和自然月，统计至所选日期。${data.provisional ? '最近 7 天仍可补报。' : ''}缺少样本或无法计算时显示 —。</p>
  ${data.warning ? `<p class="warning">已达到产品每日 ${display(data.dailyLimit)} 份报告预算的 70% 或以上，请核对账户共享额度。</p>` : ''}
  <div class="cards">${cards.map(([label, value]) => `<div>${label}<b>${display(value)}</b></div>`).join('')}</div>
  <p>存量首次观察 ${display(daily?.existing)} · 来源不明 ${display(daily?.unknown)} · 仅新增计入累计激活</p>
  ${table('系统与架构', ['系统', '架构', '新增', '日活', '日活占比', '周活', '月活'],
    data.platforms.map(p => [p.platform, p.arch, p.activated, p.active, percent(p.percent), p.weekly, p.monthly]))}
  ${table('当日首个入口与版本', ['入口', '版本', '日活', '可比较', '升级', '回退'],
    data.versions.map(v => [v.entry, v.version, v.active, v.comparable, v.upgrades, v.downgrades]))}
  ${table('当日回访', ['激活日', '间隔', '当日新增基数', '回访', '留存率'],
    data.retention.map(r => [r.cohort, `${r.offset} 天`, r.activated, r.returned, percent(r.percent)]))}
  ${table('近 31 天有报告的日期', ['日期', '日活', '新增', '存量首次观察', '来源不明', '升级率'],
    data.history.map(d => [d.day, d.active, d.activated, d.existing, d.unknown, percent(rate(d.upgrades, d.comparable))]))}`}
  </main></html>`;
}

export async function serveReports(request, env, registry, today) {
  if (request.method !== 'GET') return new Response(null, { status: 405, headers });
  if (!env.REPORT_READERS) return new Response(null, { status: 503, headers });
  const allowed = reader(request, env.REPORT_READERS);
  if (!allowed) return new Response(null, { status: 401, headers: { ...headers, 'WWW-Authenticate': 'Basic realm="Rockfox Analytics"' } });
  const products = [...registry].filter(([id]) => allowed.includes(id));
  const { pathname, searchParams } = new URL(request.url);
  const match = /^\/([a-z][a-z0-9-]{0,39})(\.json)?$/.exec(pathname);
  if (pathname !== '/' && (!match || !products.some(([id]) => id === match[1]))) {
    return new Response(null, { status: 404, headers });
  }
  const day = searchParams.get('day') ?? today;
  if (!isDay(day) || day > today || day < '2000-01-01' || searchParams.size > 1 || (searchParams.size && !searchParams.has('day'))) {
    return new Response(null, { status: 400, headers });
  }
  const data = match && await summary(env.DB, match[1], registry.get(match[1]), day, today);
  if (match?.[2]) return Response.json(data, { headers: { ...headers,
    'Content-Disposition': `attachment; filename="${match[1]}-${day}.json"` } });
  return new Response(dashboard(products, data, today), { headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' } });
}
