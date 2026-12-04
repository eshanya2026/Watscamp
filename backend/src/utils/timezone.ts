import { DateTime } from 'luxon';
import { ENV } from '../config/env.js';

export type DateRangePreset =
  | 'today'
  | 'yesterday'
  | 'this_week'
  | 'last_week'
  | 'this_month'
  | 'last_month'
  | 'this_year'
  | 'custom';

export interface ResolvedDateRange {
  preset: DateRangePreset;
  timezone: string;
  startUtc: Date;
  endUtc: Date;
  fromDate: string; // YYYY-MM-DD in timezone
  toDate: string;   // YYYY-MM-DD in timezone
  label: string;
}

export function getAppTimezone(tz?: string): string {
  return tz || ENV.APP_TIMEZONE || 'Asia/Kolkata';
}

/**
 * Resolves a dashboard/report date filter into exact inclusive UTC boundaries
 * based on calendar days in APP_TIMEZONE (default Asia/Kolkata).
 * Weeks start on Monday (ISO weekday 1).
 */
export function resolveDateRange(params: {
  range?: string;
  from?: string;
  to?: string;
  now?: Date;
  timezone?: string;
}): ResolvedDateRange {
  const timezone = getAppTimezone(params.timezone);
  const nowLocal = DateTime.fromJSDate(params.now ?? new Date(), { zone: timezone });
  const rawRange = (params.range || 'this_month').toLowerCase() as DateRangePreset;

  let startLocal: DateTime;
  let endLocal: DateTime;
  let preset: DateRangePreset = rawRange;
  let label = 'This Month';

  switch (rawRange) {
    case 'today': {
      startLocal = nowLocal.startOf('day');
      endLocal = nowLocal.endOf('day');
      label = 'Today';
      break;
    }
    case 'yesterday': {
      const y = nowLocal.minus({ days: 1 });
      startLocal = y.startOf('day');
      endLocal = y.endOf('day');
      label = 'Yesterday';
      break;
    }
    case 'this_week': {
      // Luxon weekday: 1 = Monday ... 7 = Sunday
      startLocal = nowLocal.minus({ days: nowLocal.weekday - 1 }).startOf('day');
      endLocal = startLocal.plus({ days: 6 }).endOf('day');
      label = 'This Week';
      break;
    }
    case 'last_week': {
      const thisMon = nowLocal.minus({ days: nowLocal.weekday - 1 }).startOf('day');
      startLocal = thisMon.minus({ days: 7 });
      endLocal = thisMon.minus({ days: 1 }).endOf('day');
      label = 'Last Week';
      break;
    }
    case 'last_month': {
      const prev = nowLocal.minus({ months: 1 });
      startLocal = prev.startOf('month');
      endLocal = prev.endOf('month');
      label = 'Last Month';
      break;
    }
    case 'this_year': {
      startLocal = nowLocal.startOf('year');
      endLocal = nowLocal.endOf('year');
      label = 'This Year';
      break;
    }
    case 'custom': {
      if (!params.from || !params.to) {
        throw new Error('Custom range requires both from and to dates (YYYY-MM-DD).');
      }
      const parsedFrom = DateTime.fromISO(params.from, { zone: timezone });
      const parsedTo = DateTime.fromISO(params.to, { zone: timezone });
      if (!parsedFrom.isValid || !parsedTo.isValid) {
        throw new Error('Invalid custom date format. Expected YYYY-MM-DD.');
      }
      if (parsedFrom > parsedTo) {
        throw new Error('From date must be on or before To date.');
      }
      startLocal = parsedFrom.startOf('day');
      endLocal = parsedTo.endOf('day');
      label = `${parsedFrom.toFormat('dd LLL yyyy')} – ${parsedTo.toFormat('dd LLL yyyy')}`;
      break;
    }
    case 'this_month':
    default: {
      preset = 'this_month';
      startLocal = nowLocal.startOf('month');
      endLocal = nowLocal.endOf('month');
      label = 'This Month';
      break;
    }
  }

  return {
    preset,
    timezone,
    startUtc: startLocal.toUTC().toJSDate(),
    endUtc: endLocal.toUTC().toJSDate(),
    fromDate: startLocal.toISODate()!,
    toDate: endLocal.toISODate()!,
    label,
  };
}

export interface ActivityBucketDef {
  key: string;       // YYYY-MM-DD for day, YYYY-MM for month
  label: string;     // Display label e.g. "03 Dec" or "Dec 2026"
  fullDateLabel: string;
}

export function buildActivityBuckets(
  range: ResolvedDateRange,
  granularity: 'day' | 'month'
): ActivityBucketDef[] {
  const startLocal = DateTime.fromISO(range.fromDate, { zone: range.timezone }).startOf('day');
  const endLocal = DateTime.fromISO(range.toDate, { zone: range.timezone }).startOf('day');
  const buckets: ActivityBucketDef[] = [];

  if (granularity === 'month') {
    let cursor = startLocal.startOf('month');
    const last = endLocal.startOf('month');
    while (cursor <= last && buckets.length < 48) {
      buckets.push({
        key: cursor.toFormat('yyyy-MM'),
        label: cursor.toFormat('LLL yyyy'),
        fullDateLabel: cursor.toFormat('LLLL yyyy'),
      });
      cursor = cursor.plus({ months: 1 });
    }
    return buckets;
  }

  let cursor = startLocal;
  while (cursor <= endLocal && buckets.length < 400) {
    buckets.push({
      key: cursor.toISODate()!,
      label: cursor.toFormat('dd LLL'),
      fullDateLabel: cursor.toFormat('dd LLL yyyy'),
    });
    cursor = cursor.plus({ days: 1 });
  }
  return buckets;
}

export function formatBucketKey(date: Date, granularity: 'day' | 'month', timezone?: string): string {
  const dt = DateTime.fromJSDate(date, { zone: getAppTimezone(timezone) });
  return granularity === 'month' ? dt.toFormat('yyyy-MM') : dt.toISODate()!;
}

export function formatIstDisplay(date: Date | string | null | undefined, timezone?: string): string {
  if (!date) return '—';
  const d = typeof date === 'string' ? new Date(date) : date;
  if (Number.isNaN(d.getTime())) return '—';
  return `${DateTime.fromJSDate(d, { zone: getAppTimezone(timezone) }).toFormat('dd LLL yyyy, hh:mm a')} IST`;
}

export function parseLocalDateTimeToUtc(
  localIsoWithoutZone: string,
  timezone?: string
): Date | null {
  const tz = getAppTimezone(timezone);
  const dt = DateTime.fromISO(localIsoWithoutZone, { zone: tz });
  if (!dt.isValid) return null;
  return dt.toUTC().toJSDate();
}

