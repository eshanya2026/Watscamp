import { EmployeeModel } from '../../models/Employee.js';
import { CampaignRunModel } from '../../models/CampaignRun.js';
import { CAMPAIGN_RULES } from '../../config/rules.js';
import { formatIstDisplay, resolveDateRange } from '../../utils/timezone.js';
import { getDashboardAndReportAnalytics } from './reportingService.js';
import { explainReportAnswerWithAi, planReportQuestionWithAi, ReportQuerySpec } from '../ai/aiService.js';

export interface ReportQaResponse {
  question: string;
  needsClarification: boolean;
  clarificationQuestion?: string;
  suggestions?: string[];
  dataAvailable: boolean;
  answer: string;
  interpretedPeriod: {
    label: string;
    fromDate: string;
    toDate: string;
    timezone: string;
  };
  interpretedFilters: string[];
  tablePreview?: Array<Record<string, string | number>>;
  providerUsed: 'gemini' | 'groq' | 'demo';
  isDemoResponse: boolean;
}

export async function answerReportQuestion(
  question: string,
  campaign?: { campaignId: string; title: string },
): Promise<ReportQaResponse> {
  const cleanQuestion = question.trim();
  if (!cleanQuestion) {
    throw new Error('Please enter a question about your campaign reports.');
  }

  const knownDepartments = await EmployeeModel.distinct('department');
  const plan = await planReportQuestionWithAi({
    question: cleanQuestion,
    knownDepartments,
  });

  const spec: ReportQuerySpec = plan.spec;
  const resolvedRange = resolveDateRange({
    range: spec.dateRangePreset,
    from: spec.customFrom,
    to: spec.customTo,
  });

  const interpretedPeriod = {
    label: resolvedRange.label,
    fromDate: resolvedRange.fromDate,
    toDate: resolvedRange.toDate,
    timezone: resolvedRange.timezone,
  };

  const interpretedFilters: string[] = [
    `Period: ${resolvedRange.label} (${resolvedRange.fromDate} to ${resolvedRange.toDate} ${resolvedRange.timezone})`,
  ];
  if (campaign) interpretedFilters.push(`Campaign: ${campaign.title}`);
  if (spec.department) interpretedFilters.push(`Department: ${spec.department}`);
  if (spec.campaignSearch) interpretedFilters.push(`Campaign match: "${spec.campaignSearch}"`);
  if (spec.metric) interpretedFilters.push(`Metric: ${spec.metric}`);

  if (spec.intent === 'unavailable') {
    return {
      question: cleanQuestion,
      needsClarification: false,
      dataAvailable: false,
      answer: spec.unavailableReason || 'That information is not available in campaign reporting.',
      interpretedPeriod,
      interpretedFilters,
      providerUsed: plan.providerUsed,
      isDemoResponse: plan.isDemoResponse,
    };
  }

  if (spec.intent === 'clarify') {
    return {
      question: cleanQuestion,
      needsClarification: true,
      clarificationQuestion:
        spec.clarificationQuestion || 'Could you specify which metric or campaign you would like to analyze?',
      suggestions: [
        'How many messages did Nursing read last month?',
        'Which department had the most failed messages this week?',
        'Compare replies for the last three auditorium campaigns.',
      ],
      dataAvailable: false,
      answer:
        spec.clarificationQuestion || 'Could you specify which metric or campaign you would like to analyze?',
      interpretedPeriod,
      interpretedFilters,
      providerUsed: plan.providerUsed,
      isDemoResponse: plan.isDemoResponse,
    };
  }

  // Execute ONLY validated allowlisted DB queries
  if (spec.intent === 'metric_by_department') {
    const dept = spec.department || '';
    const metric = spec.metric || 'read';
    const analytics = await getDashboardAndReportAnalytics({
      campaignId: campaign?.campaignId,
      range: spec.dateRangePreset,
      from: spec.customFrom,
      to: spec.customTo,
      department: dept || undefined,
    });

    const deptRow = analytics.departmentBreakdown.find(
      (d) => d.department.toLowerCase() === dept.toLowerCase()
    );
    const departmentExists = knownDepartments.some(
      (d) => d.toLowerCase() === dept.toLowerCase()
    );

    const value = deptRow ? deptRow[metric] : 0;
    const computedResults = {
      kind: 'metric_by_department',
      department: dept,
      metric,
      value,
      departmentMissing: !departmentExists && !deptRow,
    };

    const explained = await explainReportAnswerWithAi({
      question: cleanQuestion,
      interpretedPeriod: `${resolvedRange.label} (${resolvedRange.fromDate} to ${resolvedRange.toDate} ${resolvedRange.timezone})`,
      interpretedFilters,
      computedResults,
    });

    return {
      question: cleanQuestion,
      needsClarification: false,
      dataAvailable: Boolean(deptRow) || departmentExists,
      answer: explained.answer,
      interpretedPeriod,
      interpretedFilters,
      tablePreview: deptRow
        ? [
            {
              Department: deptRow.department,
              Campaigns: deptRow.campaigns,
              Sent: deptRow.sent,
              Read: deptRow.read,
              Failed: deptRow.failed,
              Replies: deptRow.replies,
            },
          ]
        : [],
      providerUsed: explained.providerUsed,
      isDemoResponse: explained.isDemoResponse,
    };
  }

  if (spec.intent === 'top_department_by_metric') {
    const metric = spec.metric || 'failed';
    const analytics = await getDashboardAndReportAnalytics({
      campaignId: campaign?.campaignId,
      range: spec.dateRangePreset,
      from: spec.customFrom,
      to: spec.customTo,
    });

    const sorted = [...analytics.departmentBreakdown]
      .map((d) => ({ department: d.department, value: d[metric] }))
      .filter((d) => d.value > 0)
      .sort((a, b) => b.value - a.value)
      .slice(0, spec.limit || 5);

    const explained = await explainReportAnswerWithAi({
      question: cleanQuestion,
      interpretedPeriod: `${resolvedRange.label} (${resolvedRange.fromDate} to ${resolvedRange.toDate} ${resolvedRange.timezone})`,
      interpretedFilters,
      computedResults: {
        kind: 'top_department_by_metric',
        metric,
        rows: sorted,
      },
    });

    return {
      question: cleanQuestion,
      needsClarification: false,
      dataAvailable: sorted.length > 0,
      answer: explained.answer,
      interpretedPeriod,
      interpretedFilters,
      tablePreview: sorted.map((r) => ({ Department: r.department, [capitalize(metric)]: r.value })),
      providerUsed: explained.providerUsed,
      isDemoResponse: explained.isDemoResponse,
    };
  }

  if (spec.intent === 'compare_campaigns') {
    const metric = spec.metric || 'replies';
    const limit = spec.limit || 3;
    const launchedStatuses = CAMPAIGN_RULES.dispatchRules.launchedRunStatusesForReporting;

    const query: Record<string, unknown> = {
      ...(campaign ? { campaignId: campaign.campaignId } : {}),
      status: { $in: launchedStatuses },
      actualStartedAt: { $gte: resolvedRange.startUtc, $lte: resolvedRange.endUtc },
    };
    if (spec.campaignSearch) {
      query.title = { $regex: escapeRegex(spec.campaignSearch), $options: 'i' };
    }

    const matchingRuns = await CampaignRunModel.find(query)
      .sort({ actualStartedAt: -1 })
      .limit(limit)
      .lean();

    const analytics = await getDashboardAndReportAnalytics({
      campaignId: campaign?.campaignId,
      range: spec.dateRangePreset,
      from: spec.customFrom,
      to: spec.customTo,
    });
    const runMap = new Map(analytics.runs.map((r) => [r.runId, r]));

    const compared = matchingRuns.map((run) => {
      const agg = runMap.get(run.runId);
      const value =
        metric === 'campaigns'
          ? 1
          : metric === 'sent'
            ? agg?.sent ?? run.metrics?.sentCount ?? 0
            : metric === 'read'
              ? agg?.read ?? run.metrics?.readCount ?? 0
              : metric === 'failed'
                ? agg?.failed ?? run.metrics?.failedCount ?? 0
                : agg?.replies ?? run.metrics?.replyCount ?? 0;
      return {
        runId: run.runId,
        title: run.title,
        launchedAtIst: formatIstDisplay(run.actualStartedAt, resolvedRange.timezone),
        value,
      };
    });

    const explained = await explainReportAnswerWithAi({
      question: cleanQuestion,
      interpretedPeriod: `${resolvedRange.label} (${resolvedRange.fromDate} to ${resolvedRange.toDate} ${resolvedRange.timezone})`,
      interpretedFilters,
      computedResults: {
        kind: 'compare_campaigns',
        metric,
        runs: compared,
      },
    });

    return {
      question: cleanQuestion,
      needsClarification: false,
      dataAvailable: compared.length > 0,
      answer: explained.answer,
      interpretedPeriod,
      interpretedFilters,
      tablePreview: compared.map((r) => ({
        Campaign: r.title,
        Launched: r.launchedAtIst,
        [capitalize(metric)]: r.value,
      })),
      providerUsed: explained.providerUsed,
      isDemoResponse: explained.isDemoResponse,
    };
  }

  // Default: summary
  const analytics = await getDashboardAndReportAnalytics({
    campaignId: campaign?.campaignId,
    range: spec.dateRangePreset,
    from: spec.customFrom,
    to: spec.customTo,
    department: spec.department,
  });

  const explained = await explainReportAnswerWithAi({
    question: cleanQuestion,
    interpretedPeriod: `${resolvedRange.label} (${resolvedRange.fromDate} to ${resolvedRange.toDate} ${resolvedRange.timezone})`,
    interpretedFilters,
    computedResults: {
      kind: 'summary',
      totals: {
        campaigns: analytics.kpis.totalCampaigns,
        sent: analytics.kpis.messagesSent,
        read: analytics.kpis.messagesRead,
        failed: analytics.kpis.messagesFailed,
        replies: analytics.kpis.repliesReceived,
      },
    },
  });

  return {
    question: cleanQuestion,
    needsClarification: false,
    dataAvailable:
      analytics.kpis.totalCampaigns > 0 ||
      analytics.kpis.messagesSent > 0 ||
      analytics.kpis.messagesRead > 0 ||
      analytics.kpis.messagesFailed > 0 ||
      analytics.kpis.repliesReceived > 0,
    answer: explained.answer,
    interpretedPeriod,
    interpretedFilters,
    tablePreview: [
      {
        Campaigns: analytics.kpis.totalCampaigns,
        Sent: analytics.kpis.messagesSent,
        Read: analytics.kpis.messagesRead,
        Failed: analytics.kpis.messagesFailed,
        Replies: analytics.kpis.repliesReceived,
      },
    ],
    providerUsed: explained.providerUsed,
    isDemoResponse: explained.isDemoResponse,
  };
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

