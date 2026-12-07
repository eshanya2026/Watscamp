import { DateTime } from 'luxon';
import { CAMPAIGN_RULES } from '../../config/rules.js';
import { CampaignRunModel } from '../../models/CampaignRun.js';
import { RunRecipientModel } from '../../models/RunRecipient.js';
import { InboundReplyModel } from '../../models/InboundReply.js';
import {
  buildActivityBuckets,
  formatBucketKey,
  formatIstDisplay,
  getAppTimezone,
  resolveDateRange,
  ResolvedDateRange,
} from '../../utils/timezone.js';

export interface DashboardReportFilters {
  range?: string;
  from?: string;
  to?: string;
  granularity?: 'day' | 'month';
  department?: string;
  campaignId?: string;
}

export interface ActivityBucketRow {
  key: string;
  label: string;
  fullDateLabel: string;
  sent: number;
  read: number;
  failed: number;
  replies: number;
}

export interface DepartmentBreakdownRow {
  department: string;
  campaigns: number;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  replies: number;
}

export interface RunFailureReasonSummary {
  reason: string;
  category: string;
  count: number;
}

export interface LiveMonitorRunRow {
  runId: string;
  campaignId: string;
  title: string;
  status: string;
  holdReason?: string;
  providerTemplateName: string;
  providerTemplateStatus: string;
  actionableError?: string;
  providerDiagnostics?: string;
  requestedSendAt: string;
  requestedSendAtIst: string;
  actualStartedAtIst: string;
  completedAtIst: string;
  confirmedAtIst: string;
  departments: string[];
  excludedCount: number;
  metrics: {
    totalDestinations: number;
    sentCount: number;
    deliveredCount: number;
    readCount: number;
    failedCount: number;
    replyCount: number;
  };
  failureReasons: RunFailureReasonSummary[];
}

function buildFailureMapByRun(
  failedRecipients: Array<{ runId: string; lastError?: string; failureCategory?: string }>
): Map<string, RunFailureReasonSummary[]> {
  const map = new Map<string, RunFailureReasonSummary[]>();
  for (const fr of failedRecipients) {
    const cleanReason =
      String(fr.lastError || '')
        .replace(/\bWATI\b/gi, 'WhatsApp gateway')
        .trim() || 'WhatsApp delivery failed';
    const cat = String(fr.failureCategory || 'gateway_error');
    const arr = map.get(fr.runId) || [];
    const existing = arr.find((x) => x.reason === cleanReason && x.category === cat);
    if (existing) {
      existing.count += 1;
    } else {
      arr.push({ reason: cleanReason, category: cat, count: 1 });
    }
    map.set(fr.runId, arr);
  }
  return map;
}

/**
 * Returns live, queued/pending, scheduled, and today-completed runs in Asia/Kolkata.
 * Completed runs from previous calendar days automatically roll off Live Monitor into Reports.
 */
export async function getLiveMonitorRuns(now: Date = new Date()): Promise<{
  timezone: string;
  localDate: string;
  runs: LiveMonitorRunRow[];
}> {
  const tz = getAppTimezone();
  const localNow = DateTime.fromJSDate(now, { zone: tz });
  const todayStartUtc = localNow.startOf('day').toJSDate();

  const candidates = await CampaignRunModel.find({
    $or: [
      { status: { $in: ['Queued', 'Scheduled', 'Sending', 'Needs attention'] } },
      {
        status: { $in: ['Completed', 'Partially failed'] },
        $or: [
          { completedAt: { $gte: todayStartUtc } },
          { completedAt: null, actualStartedAt: { $gte: todayStartUtc } },
          { completedAt: { $exists: false }, actualStartedAt: { $gte: todayStartUtc } },
          { completedAt: null, actualStartedAt: null, confirmedAt: { $gte: todayStartUtc } },
        ],
      },
    ],
  })
    .sort({ confirmedAt: -1 })
    .limit(50)
    .lean();

  const runIds = candidates.map((r) => r.runId);
  const failedRecipients =
    runIds.length > 0
      ? await RunRecipientModel.find({ runId: { $in: runIds }, status: 'failed' })
          .select('runId lastError failureCategory')
          .lean()
      : [];

  const failureMap = buildFailureMapByRun(failedRecipients);

  const runs: LiveMonitorRunRow[] = candidates.map((run) => {
    const stats = run.audienceStats;
    const excludedCount =
      (stats?.excludedOptOutCount || 0) +
      (stats?.excludedInactiveCount || 0) +
      (stats?.excludedInvalidPhoneCount || 0) +
      (stats?.duplicatePhoneCollapsedCount || 0);
    return {
      runId: run.runId,
      campaignId: run.campaignId,
      title: run.title,
      status: run.status,
      holdReason: run.holdReason,
      providerTemplateName: run.providerTemplateName,
      providerTemplateStatus: run.providerTemplateStatus,
      actionableError: run.actionableError,
      providerDiagnostics: run.providerDiagnostics,
      requestedSendAt: run.requestedSendAt ? new Date(run.requestedSendAt).toISOString() : '',
      requestedSendAtIst: formatIstDisplay(run.requestedSendAt, tz),
      actualStartedAtIst: formatIstDisplay(run.actualStartedAt, tz),
      completedAtIst: formatIstDisplay(run.completedAt, tz),
      confirmedAtIst: formatIstDisplay(run.confirmedAt, tz),
      departments: (run.departmentSnapshot || []).map((d) => d.department),
      excludedCount,
      metrics: {
        totalDestinations: run.metrics?.totalDestinations || 0,
        sentCount: run.metrics?.sentCount || 0,
        deliveredCount: run.metrics?.deliveredCount || 0,
        readCount: run.metrics?.readCount || 0,
        failedCount: run.metrics?.failedCount || 0,
        replyCount: run.metrics?.replyCount || 0,
      },
      failureReasons: failureMap.get(run.runId) || [],
    };
  });

  return {
    timezone: tz,
    localDate: localNow.toISODate() || '',
    runs,
  };
}

export async function getDashboardAndReportAnalytics(filters: DashboardReportFilters) {
  const dateRange: ResolvedDateRange = resolveDateRange({
    range: filters.range,
    from: filters.from,
    to: filters.to,
  });
  const granularity: 'day' | 'month' = filters.granularity === 'month' ? 'month' : 'day';
  const launchedStatuses = CAMPAIGN_RULES.dispatchRules.launchedRunStatusesForReporting;

  const runBaseMatch: Record<string, unknown> = {
    status: { $in: launchedStatuses },
    actualStartedAt: { $gte: dateRange.startUtc, $lte: dateRange.endUtc },
  };
  if (filters.campaignId) {
    runBaseMatch.campaignId = filters.campaignId;
  }
  if (filters.department) {
    runBaseMatch['departmentSnapshot.department'] = filters.department;
  }

  // Launched runs in the selected period (excludes Drafts, Scheduled, unstarted Queued, Cancelled)
  const launchedRuns = await CampaignRunModel.find(runBaseMatch)
    .sort({ actualStartedAt: -1 })
    .lean();

  const totalCampaigns = launchedRuns.length;

  // Department campaign counts from preserved audience department snapshots (1 run = 1 count per targeted dept)
  const deptCampaignMap = new Map<string, number>();
  for (const run of launchedRuns) {
    const seenDepts = new Set<string>();
    for (const entry of run.departmentSnapshot || []) {
      if (filters.department && entry.department !== filters.department) continue;
      if (entry.recipientCount > 0 && !seenDepts.has(entry.department)) {
        seenDepts.add(entry.department);
        deptCampaignMap.set(entry.department, (deptCampaignMap.get(entry.department) || 0) + 1);
      }
    }
  }

  // Optional scope restriction for recipient event queries when department/campaignId filter is active
  const recipientScope: Record<string, unknown> = {};
  if (filters.department) {
    recipientScope.departmentSnapshot = filters.department;
  }
  if (filters.campaignId) {
    recipientScope.campaignId = filters.campaignId;
  }

  // Event-timestamp queries (each delivery milestone counted once per recipient, at its event timestamp)
  const [sentRecs, deliveredRecs, readRecs, failedRecs, replyDocs] = await Promise.all([
    RunRecipientModel.find({
      ...recipientScope,
      sentAt: { $gte: dateRange.startUtc, $lte: dateRange.endUtc },
    })
      .select('runId departmentSnapshot sentAt')
      .lean(),
    RunRecipientModel.find({
      ...recipientScope,
      deliveredAt: { $gte: dateRange.startUtc, $lte: dateRange.endUtc },
    })
      .select('runId departmentSnapshot deliveredAt')
      .lean(),
    RunRecipientModel.find({
      ...recipientScope,
      readAt: { $gte: dateRange.startUtc, $lte: dateRange.endUtc },
    })
      .select('runId departmentSnapshot readAt')
      .lean(),
    RunRecipientModel.find({
      ...recipientScope,
      failedAt: { $gte: dateRange.startUtc, $lte: dateRange.endUtc },
    })
      .select('runId departmentSnapshot failedAt')
      .lean(),
    InboundReplyModel.find({
      attributionStatus: 'attributed',
      ...(filters.department ? { departmentSnapshot: filters.department } : {}),
      ...(filters.campaignId ? { campaignId: filters.campaignId } : {}),
      repliedAt: { $gte: dateRange.startUtc, $lte: dateRange.endUtc },
    })
      .select('runId departmentSnapshot repliedAt')
      .lean(),
  ]);

  const bucketDefs = buildActivityBuckets(dateRange, granularity);
  const bucketMap = new Map<string, ActivityBucketRow>();
  for (const b of bucketDefs) {
    bucketMap.set(b.key, {
      key: b.key,
      label: b.label,
      fullDateLabel: b.fullDateLabel,
      sent: 0,
      read: 0,
      failed: 0,
      replies: 0,
    });
  }

  const deptMetricsMap = new Map<
    string,
    { sent: number; delivered: number; read: number; failed: number; replies: number }
  >();
  const ensureDept = (dept: string) => {
    if (!deptMetricsMap.has(dept)) {
      deptMetricsMap.set(dept, { sent: 0, delivered: 0, read: 0, failed: 0, replies: 0 });
    }
    return deptMetricsMap.get(dept)!;
  };

  const runEventMetricsMap = new Map<
    string,
    { sent: number; delivered: number; read: number; failed: number; replies: number }
  >();
  const ensureRun = (runId: string) => {
    if (!runEventMetricsMap.has(runId)) {
      runEventMetricsMap.set(runId, { sent: 0, delivered: 0, read: 0, failed: 0, replies: 0 });
    }
    return runEventMetricsMap.get(runId)!;
  };

  for (const r of sentRecs) {
    if (r.sentAt) {
      const k = formatBucketKey(r.sentAt, granularity, dateRange.timezone);
      const bucket = bucketMap.get(k);
      if (bucket) bucket.sent += 1;
      ensureDept(r.departmentSnapshot).sent += 1;
      ensureRun(r.runId).sent += 1;
    }
  }
  for (const r of deliveredRecs) {
    if (r.deliveredAt) {
      ensureDept(r.departmentSnapshot).delivered += 1;
      ensureRun(r.runId).delivered += 1;
    }
  }
  for (const r of readRecs) {
    if (r.readAt) {
      const k = formatBucketKey(r.readAt, granularity, dateRange.timezone);
      const bucket = bucketMap.get(k);
      if (bucket) bucket.read += 1;
      ensureDept(r.departmentSnapshot).read += 1;
      ensureRun(r.runId).read += 1;
    }
  }
  for (const r of failedRecs) {
    if (r.failedAt) {
      const k = formatBucketKey(r.failedAt, granularity, dateRange.timezone);
      const bucket = bucketMap.get(k);
      if (bucket) bucket.failed += 1;
      ensureDept(r.departmentSnapshot).failed += 1;
      ensureRun(r.runId).failed += 1;
    }
  }
  for (const rep of replyDocs) {
    if (rep.repliedAt) {
      const k = formatBucketKey(rep.repliedAt, granularity, dateRange.timezone);
      const bucket = bucketMap.get(k);
      if (bucket) bucket.replies += 1;
      if (rep.departmentSnapshot) {
        ensureDept(rep.departmentSnapshot).replies += 1;
      }
      if (rep.runId) {
        ensureRun(rep.runId).replies += 1;
      }
    }
  }

  // Merge department list (ordered by campaign count descending, then sent count descending)
  const allDepts = new Set<string>([
    ...deptCampaignMap.keys(),
    ...deptMetricsMap.keys(),
  ]);
  const departmentBreakdown: DepartmentBreakdownRow[] = Array.from(allDepts)
    .map((dept) => {
      const m = deptMetricsMap.get(dept) || { sent: 0, delivered: 0, read: 0, failed: 0, replies: 0 };
      return {
        department: dept,
        campaigns: deptCampaignMap.get(dept) || 0,
        sent: m.sent,
        delivered: m.delivered,
        read: m.read,
        failed: m.failed,
        replies: m.replies,
      };
    })
    .sort((a, b) => b.campaigns - a.campaigns || b.sent - a.sent || a.department.localeCompare(b.department));

  // Campaign-run table rows (combine launched runs + any run that had milestone events in the window)
  const runIdSet = new Set<string>(launchedRuns.map((r) => r.runId));
  for (const runId of runEventMetricsMap.keys()) {
    runIdSet.add(runId);
  }
  const allRelevantRuns =
    runIdSet.size > 0
      ? await CampaignRunModel.find({
          runId: { $in: Array.from(runIdSet) },
          status: { $in: launchedStatuses },
        })
          .sort({ actualStartedAt: -1, confirmedAt: -1 })
          .lean()
      : [];

  // Live queue + recently confirmed monitor runs (includes Queued awaiting Meta approval, Scheduled, Sending, plus completed runs)
  const monitorMatch: Record<string, unknown> = {
    status: { $in: ['Queued', 'Scheduled', 'Sending', 'Completed', 'Partially failed', 'Needs attention'] },
  };
  if (filters.campaignId) {
    monitorMatch.campaignId = filters.campaignId;
  }
  if (filters.department) {
    monitorMatch['departmentSnapshot.department'] = filters.department;
  }
  const monitorCandidates = await CampaignRunModel.find(monitorMatch)
    .sort({ confirmedAt: -1 })
    .limit(30)
    .lean();

  const monitorRunIds = Array.from(
    new Set([...allRelevantRuns.map((r) => r.runId), ...monitorCandidates.map((r) => r.runId)])
  );
  const failedRecipientsForMonitor =
    monitorRunIds.length > 0
      ? await RunRecipientModel.find({
          runId: { $in: monitorRunIds },
          status: 'failed',
        })
          .select('runId lastError lastErrorCode failureCategory')
          .lean()
      : [];

  const failureMapByRun = buildFailureMapByRun(failedRecipientsForMonitor);

  const runsTable = allRelevantRuns.map((run) => {
    const ev = runEventMetricsMap.get(run.runId) || { sent: 0, delivered: 0, read: 0, failed: 0, replies: 0 };
    return {
      runId: run.runId,
      campaignId: run.campaignId,
      title: run.title,
      status: run.status,
      requestedSendAt: run.requestedSendAt,
      requestedSendAtIst: formatIstDisplay(run.requestedSendAt, dateRange.timezone),
      actualStartedAt: run.actualStartedAt,
      actualStartedAtIst: formatIstDisplay(run.actualStartedAt, dateRange.timezone),
      departments: (run.departmentSnapshot || []).map((d) => d.department),
      totalDestinations: run.metrics?.totalDestinations || 0,
      sent: ev.sent,
      delivered: ev.delivered,
      read: ev.read,
      failed: ev.failed,
      replies: ev.replies,
      lifetimeMetrics: run.metrics,
      failureReasons: failureMapByRun.get(run.runId) || [],
    };
  });

  const monitorRuns: LiveMonitorRunRow[] = monitorCandidates.map((run) => {
    const stats = run.audienceStats;
    const excludedCount =
      (stats?.excludedOptOutCount || 0) +
      (stats?.excludedInactiveCount || 0) +
      (stats?.excludedInvalidPhoneCount || 0) +
      (stats?.duplicatePhoneCollapsedCount || 0);
    return {
      runId: run.runId,
      campaignId: run.campaignId,
      title: run.title,
      status: run.status,
      holdReason: run.holdReason,
      providerTemplateName: run.providerTemplateName,
      providerTemplateStatus: run.providerTemplateStatus,
      actionableError: run.actionableError,
      providerDiagnostics: run.providerDiagnostics,
      requestedSendAt: run.requestedSendAt ? new Date(run.requestedSendAt).toISOString() : '',
      requestedSendAtIst: formatIstDisplay(run.requestedSendAt, dateRange.timezone),
      actualStartedAtIst: formatIstDisplay(run.actualStartedAt, dateRange.timezone),
      completedAtIst: formatIstDisplay(run.completedAt, dateRange.timezone),
      confirmedAtIst: formatIstDisplay(run.confirmedAt, dateRange.timezone),
      departments: (run.departmentSnapshot || []).map((d) => d.department),
      excludedCount,
      metrics: {
        totalDestinations: run.metrics?.totalDestinations || 0,
        sentCount: run.metrics?.sentCount || 0,
        deliveredCount: run.metrics?.deliveredCount || 0,
        readCount: run.metrics?.readCount || 0,
        failedCount: run.metrics?.failedCount || 0,
        replyCount: run.metrics?.replyCount || 0,
      },
      failureReasons: failureMapByRun.get(run.runId) || [],
    };
  });

  return {
    dateRange: {
      preset: dateRange.preset,
      timezone: dateRange.timezone,
      fromDate: dateRange.fromDate,
      toDate: dateRange.toDate,
      label: dateRange.label,
      startUtc: dateRange.startUtc.toISOString(),
      endUtc: dateRange.endUtc.toISOString(),
    },
    granularity,
    kpis: {
      totalCampaigns,
      messagesSent: sentRecs.length,
      messagesDelivered: deliveredRecs.length,
      messagesRead: readRecs.length,
      messagesFailed: failedRecs.length,
      repliesReceived: replyDocs.length,
    },
    activitySeries: Array.from(bucketMap.values()),
    campaignsByDepartment: departmentBreakdown
      .filter((d) => d.campaigns > 0)
      .map((d) => ({ department: d.department, count: d.campaigns })),
    departmentBreakdown,
    runs: runsTable,
    monitorRuns,
  };
}

