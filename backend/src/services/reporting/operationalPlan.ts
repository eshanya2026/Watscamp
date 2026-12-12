import { DateTime } from 'luxon';
import { getAppTimezone, type DateRangePreset } from '../../utils/timezone.js';

export const operationalIntents = [
  'campaign_list', 'campaign_status', 'campaign_details', 'campaign_months', 'launched_campaigns', 'scheduled_runs', 'live_runs', 'campaign_delivery', 'reply_people',
  'read_people', 'read_every_message', 'recipient_departments', 'sender_departments', 'creator_ranking',
  'template_changes', 'creation_duration', 'recipient_assistant_usage',
] as const;
export type OperationalIntent = typeof operationalIntents[number];

// Words for a finished or stopped run, mapped to CampaignRun statuses by runStatesIn().
const CAMPAIGN_STATE = /\b(complete[ds]?|completion|finished|done|ended|over|successful(?:ly)?|partially|partial|needs? attention|halted|stuck|cancell?ed|canceled|stopped|queued|on hold|held|waiting|draft)\b|\bfail(ed|ure)?\b(?!.*\bmessages?\b)/;

/** CampaignRun statuses a question asks about; empty means "every status". */
export function runStatesIn(question: string): string[] {
  const q = question.toLowerCase();
  const states = new Set<string>();
  if (/\b(complete[ds]?|completion|finished|done|ended|over|successful(?:ly)?)\b/.test(q)) states.add('Completed');
  if (/\bpartial(ly)?\b/.test(q)) states.add('Partially failed');
  if (/\bfail(ed|ure)?\b|needs? attention|halted|stuck/.test(q)) { states.add('Needs attention'); states.add('Partially failed'); }
  if (/cancell?ed|canceled|stopped/.test(q)) states.add('Cancelled');
  if (/queued|on hold|\bheld\b|waiting/.test(q)) states.add('Queued');
  if (/\bdraft\b/.test(q)) states.add('Draft');
  return [...states];
}

export function isCreatorRanking(question: string) {
  return /(?:creat|made|built)/i.test(question) && /campaign/i.test(question)
    && /\b(logins?|users?|accounts?|who|creator|admin)\b/i.test(question)
    && /\b(most|more|many|rank|each|per|highest|top|fewest)\b/i.test(question);
}

export function operationalIntent(question: string): OperationalIntent | undefined {
  const q = question.toLowerCase().replace(/\b(campiagn|camapign|campain|campaing)\b/g, 'campaign');
  if (/campaign/.test(q) && /month/.test(q) && !/sent|read|fail|repl|deliver/.test(q) &&
    (/this months?/.test(q) && /(?:last|previous|before) months?/.test(q) || /month.by.month|monthly|each month|per month/.test(q))) return 'campaign_months';
  if (/\bcompare\b/.test(q)) return;
  if (isCreatorRanking(q)) return 'creator_ranking';
  if (/recipient (?:ai|assistant)|recipient selection assistant/.test(q) && /time|spent|spend|long|interact|used?|turns?|commands?/.test(q)) return 'recipient_assistant_usage';
  if (/(time spent|time spends?|time taken|how long|duration)/.test(q) && /creat|draft|prepar|build/.test(q)) return 'creation_duration';
  if (/chang|edit|revision|version|modif/.test(q) && /template|content|draft|campaign|proceed|what changes/.test(q)) return 'template_changes';
  if (/department|\bdept\b/.test(q) && /most|more|highest|top|which|rank/.test(q)) {
    if (/receiv|reciev|deliver/.test(q)) return 'recipient_departments';
    if (/\b(sent|send|sends|sending)\b/.test(q) && /campaign/.test(q)) return 'sender_departments';
    return;
  }
  // Details of one campaign (or every campaign's details when none is named).
  if (/\b(details?|info|information|summary|overview|about|full report)\b/.test(q) && /campaign|run|broadcast/.test(q) && !/department|\bdept\b/.test(q)) return 'campaign_details';
  if (/schedul|upcoming|pending to send/.test(q) && /campaign|run|broadcast|message/.test(q)) return 'scheduled_runs';
  // Run state questions: completed, failed, cancelled, queued, or "status of campaigns".
  if (/campaign|run|broadcast/.test(q) && (CAMPAIGN_STATE.test(q) || /\bstatus(es)?\b/.test(q))) return 'campaign_status';
  if (/\b(live|running|in progress|ongoing|sending now|currently sending|being sent)\b/.test(q)) return 'live_runs';
  if (/read|seen|opened/.test(q) && /(?:all|every)\s+(?:the\s+)?messages?/.test(q)) return 'read_every_message';
  if (/repl|respond/.test(q) && /\b(who|names?|people|employees|staff|users|recipients)\b/.test(q)) return 'reply_people';
  if (/\b(read|seen|saw|opened|viewed)\b/.test(q) && !/repl|respond|fail/.test(q) &&
    /\b(who|whom|which|names?|people|persons?|employees?|staff|users?|recipients?|members?)\b/.test(q)) return 'read_people';
  if (/\b(to\s+whom|whom)\b/.test(q) && /\b(send|sent|deliver|delivered|receiv|reciev)\b/.test(q)) {
    return 'recipient_departments';
  }
  if (/campaign/.test(q) && !/messages?|fail|read|deliver|repl/.test(q) && /launched|sent|dispatch/.test(q)) return 'launched_campaigns';
  if (/campaign|messages?/.test(q) && /sent|send|read|seen|opened|fail|deliver|repl|respond/.test(q)) return 'campaign_delivery';
  if (/campaign/.test(q) && /list|which|how many|count|total|show|yesterday|today|month|week/.test(q)) return 'campaign_list';
}

export function questionPeriod(question: string, now = DateTime.now().setZone(getAppTimezone())): { dateRangePreset: DateRangePreset; customFrom?: string; customTo?: string; allTime?: boolean } {
  const q = question.replace(/[“"][^”"]+[”"]/g, '').toLowerCase();
  if (/this months?/.test(q) && /(?:last|previous|before) months?/.test(q)) {
    return { dateRangePreset: 'custom', customFrom: now.minus({ months: 1 }).startOf('month').toISODate()!, customTo: now.endOf('month').toISODate()! };
  }
  const relativeDays = q.match(/(?:last|past) (\d+) days?/);
  if (relativeDays && Number(relativeDays[1]) > 0) {
    return { dateRangePreset: 'custom', customFrom: now.minus({ days: Number(relativeDays[1]) - 1 }).toISODate()!, customTo: now.toISODate()! };
  }
  const relativeMonths = q.match(/(?:last|past|previous) (\d+|two|three|four|five|six) months/);
  if (relativeMonths) {
    const n = Number(relativeMonths[1]) || ['', 'one', 'two', 'three', 'four', 'five', 'six'].indexOf(relativeMonths[1]);
    return { dateRangePreset: 'custom', customFrom: now.minus({ months: n }).startOf('month').toISODate()!, customTo: now.minus({ months: 1 }).endOf('month').toISODate()! };
  }
  if (/next month|tomorrow/.test(q)) {
    const month = /next month/.test(q);
    const next = month ? now.plus({ months: 1 }) : now.plus({ days: 1 });
    return { dateRangePreset: 'custom', customFrom: next.startOf(month ? 'month' : 'day').toISODate()!, customTo: next.endOf(month ? 'month' : 'day').toISODate()! };
  }
  const dates = q.match(/\b\d{4}-\d{2}-\d{2}\b/g);
  if (dates?.length) return { dateRangePreset: 'custom', customFrom: dates[0], customTo: dates[1] || dates[0] };
  const ago = q.match(/\b(\d+|one|two|three|four|five|six) months? (?:ago|before)\b/);
  const month = Array.from({ length: 12 }, (_, i) => now.set({ month: i + 1 })).find(d =>
    new RegExp('\\b(' + d.toFormat('LLLL') + '|' + d.toFormat('LLL') + ')\\b', 'i').test(q));
  if (ago || month) {
    const year = q.match(/\b(20\d{2})\b/);
    const target = ago ? now.minus({ months: Number(ago[1]) || ['', 'one', 'two', 'three', 'four', 'five', 'six'].indexOf(ago[1]) }) : month!.set({ year: Number(year?.[1] || now.year) });
    return { dateRangePreset: 'custom', customFrom: target.startOf('month').toISODate()!, customTo: target.endOf('month').toISODate()! };
  }
  const presets: [RegExp, DateRangePreset][] = [
    [/yesterday/, 'yesterday'], [/today/, 'today'], [/(last|previous|before) months?/, 'last_month'],
    [/this months?|current month/, 'this_month'], [/(last|previous) week/, 'last_week'], [/this week/, 'this_week'], [/this year/, 'this_year'],
  ];
  return { dateRangePreset: presets.find(([pattern]) => pattern.test(q))?.[1] || 'this_month', allTime: !presets.some(([pattern]) => pattern.test(q)) };
}
