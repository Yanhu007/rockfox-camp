import { isProductionVersion } from './version.mjs';

export const CAMP_PRODUCT = 'camp';
export const REPORT_DAYS = 7;
export const RETENTION_DAYS = [1, 7, 30];
export const DAY_MS = 86_400_000;
export const utcDay = time => new Date(time).toISOString().slice(0, 10);
export const shiftDay = (day, offset) => utcDay(Date.parse(day) + offset * DAY_MS);
export const weekStart = day => shiftDay(day, -((new Date(day).getUTCDay() + 6) % 7));
export const monthStart = day => `${day.slice(0, 7)}-01`;

export function isDay(day) {
  return typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day)
    && Number.isFinite(Date.parse(day)) && utcDay(day) === day;
}

export function inReportWindow(day, today) {
  return isDay(day) && day <= today && day >= shiftDay(today, 1 - REPORT_DAYS);
}

export const exampleReport = Object.freeze({
  product_id: CAMP_PRODUCT,
  report_id: 'cc6f2161-19c0-45be-9f18-bc40b3c09627',
  day: '2026-12-29',
  platform: 'macos',
  arch: 'arm64',
  entry: 'desktop',
  version: '1.2.3',
  activation: 'new',
  first_in_week: true,
  first_in_month: true,
  retention_day: null,
  version_change: null,
});

const fields = Object.keys(exampleReport);
const slug = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(value);

// The queue and the public endpoint enforce the same closed wire format.
export function isDailyReport(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length !== fields.length
    || !fields.every(key => Object.hasOwn(row, key))) return false;
  if (!slug(row.product_id) || !slug(row.entry) || !slug(row.platform) || !slug(row.arch)
    || typeof row.report_id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(row.report_id)
    || !isDay(row.day) || !isProductionVersion(row.version) || row.version.length > 32
    || !['new', 'existing', 'unknown', 'none'].includes(row.activation)
    || typeof row.first_in_week !== 'boolean' || typeof row.first_in_month !== 'boolean'
    || !(row.retention_day === null || RETENTION_DAYS.includes(row.retention_day))
    || ![null, 'up', 'same', 'down'].includes(row.version_change)) return false;
  if (row.activation !== 'none' && (!row.first_in_week || !row.first_in_month
    || row.retention_day !== null || row.version_change !== null)) return false;
  return (row.day !== weekStart(row.day) || row.first_in_week)
    && (row.day !== monthStart(row.day) || row.first_in_month);
}

const desktopTargets = ['macos-arm64', 'macos-x64', 'windows-arm64', 'windows-x64'];
const serverTargets = [...desktopTargets, 'linux-x64', 'linux-arm64'];
export const campTargets = { desktop: desktopTargets, cli: serverTargets, portal: serverTargets };

export function supportsTarget(targets, { entry, platform, arch }) {
  return Object.hasOwn(targets, entry) && targets[entry].includes(`${platform}-${arch}`);
}
