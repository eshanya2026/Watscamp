import { GoogleGenAI } from '@google/genai';
import { ENV } from '../../config/env.js';
import { operationalIntents } from './operationalPlan.js';
import { operationalReport } from './operationalReport.js';
import { EmployeeModel } from '../../models/Employee.js';
import { CampaignModel } from '../../models/Campaign.js';
import { CampaignRunModel } from '../../models/CampaignRun.js';
import { CAMPAIGN_RULES } from '../../config/rules.js';
import { formatIstDisplay, resolveDateRange } from '../../utils/timezone.js';
import { getDashboardAndReportAnalytics } from './reportingService.js';
import { explainReportAnswerWithAi, planReportQuestionWithAi, ReportChatTurn, ReportQuerySpec, resolveReportFollowUp } from '../ai/aiService.js';
import { DownloadActionSpec, handleSpecialReportRequest, ReportUserContext } from './reportAiController.js';
import { buildActivitySummaryBundle, formatDurationHuman } from './activityReportService.js';

export type { ReportUserContext };

export interface ReportQaResponse {
  question: string;
  /** The standalone question actually answered, when a follow-up was rewritten using chat history. */
  resolvedQuestion?: string;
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
  downloadAction?: DownloadActionSpec;
  providerUsed: 'gemini' | 'groq' | 'demo' | 'database';
  isDemoResponse: boolean;
}

async function inferCampaignFromHistory(
  history: ReportChatTurn[]
): Promise<{ campaignId: string; title: string } | undefined> {
  if (!history.length) return undefined;
  const campaigns = await CampaignModel.find({ deletedAt: null })
    .sort({ createdAt: -1 })
    .select('campaignId title')
    .lean();
  if (!campaigns.length) return undefined;

  // Scan newest turn first (both answer and question) for any campaign title or ID
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const combined = `${history[i].answer || ''} ${history[i].question || ''}`.toLowerCase();
    const byId = campaigns.find((c) => combined.includes(c.campaignId.toLowerCase()));
    if (byId) return { campaignId: byId.campaignId, title: byId.title };
    const byTitle = campaigns
      .filter((c) => c.title.trim().length >= 3)
      .sort((a, b) => b.title.length - a.title.length)
      .find((c) => combined.includes(c.title.toLowerCase()));
    if (byTitle) return { campaignId: byTitle.campaignId, title: byTitle.title };
  }
  return undefined;
}

async function findExplicitCampaignInText(
  text: string
): Promise<{ campaignId: string; title: string } | undefined> {
  const clean = text.toLowerCase().trim();
  if (!clean) return undefined;
  const campaigns = await CampaignModel.find({ deletedAt: null })
    .sort({ createdAt: -1 })
    .select('campaignId title')
    .lean();
  if (!campaigns.length) return undefined;

  const byId = campaigns.find((c) => clean.includes(c.campaignId.toLowerCase()));
  if (byId) return { campaignId: byId.campaignId, title: byId.title };

  const byTitle = campaigns
    .filter((c) => c.title.trim().length >= 4)
    .sort((a, b) => b.title.length - a.title.length)
    .find((c) => clean.includes(c.title.toLowerCase()));
  if (byTitle) return { campaignId: byTitle.campaignId, title: byTitle.title };

  // Also check if user typed "<word> campaign" (e.g. "quality campaign")
  const tokens = clean
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(
      (t) =>
        t.length >= 4 &&
        !['about', 'what', 'which', 'this', 'that', 'campaign', 'campaigns', 'report', 'status', 'from', 'with', 'replied', 'read'].includes(t)
    );
  if (tokens.length > 0 && /\bcampaigns?\b/i.test(clean)) {
    const matched = campaigns.find((c) => tokens.some((t) => c.title.toLowerCase().includes(t)));
    if (matched) return { campaignId: matched.campaignId, title: matched.title };
  }
  return undefined;
}

export async function answerReportQuestion(
  question: string,
  campaign?: { campaignId: string; title: string },
  history: ReportChatTurn[] = [],
  userContext?: ReportUserContext,
): Promise<ReportQaResponse> {
  let asked = question.trim();
  if (!asked) {
    throw new Error('Please enter a question about your campaign reports.');
  }

  // If user is answering a campaign-selection prompt ("quality campaign" right after "Select the campaign..."),
  // combine it with the original question so they don't have to retype the whole question!
  const lastTurn = history.at(-1);
  if (
    lastTurn &&
    /select the campaign in the report filter|give its exact title/i.test(lastTurn.answer || '') &&
    asked.split(/\s+/).length <= 4 &&
    !/^(who|what|which|how|why|when|where|export|download|compare)\b/i.test(asked)
  ) {
    asked = `${lastTurn.question} (for campaign ${asked})`;
  }

  const explicitInQuestion = await findExplicitCampaignInText(asked);
  const isPeriodSwitchQuery =
    /\b(today|yesterday|this\s+week|last\s+week|this\s+month|last\s+month|this\s+year)\b/i.test(asked) &&
    !/\b(this|that|it|its|same)\s+campaign\b/i.test(asked);
  const effectiveCampaign =
    explicitInQuestion || campaign || (isPeriodSwitchQuery ? undefined : await inferCampaignFromHistory(history));

  const special = await handleSpecialReportRequest({
    question: asked,
    campaign: effectiveCampaign,
    history,
    userContext,
  });
  if (special.handled && special.answer) {
    const resolvedRange = resolveDateRange({ range: 'this_month' });
    return {
      question: asked,
      needsClarification: false,
      dataAvailable: true,
      answer: special.answer,
      interpretedPeriod: {
        label: resolvedRange.label,
        fromDate: resolvedRange.fromDate,
        toDate: resolvedRange.toDate,
        timezone: resolvedRange.timezone,
      },
      interpretedFilters: special.interpretedFilters || [],
      tablePreview: special.tablePreview,
      downloadAction: special.downloadAction,
      suggestions: special.suggestions,
      providerUsed: special.providerUsed || 'gemini',
      isDemoResponse: false,
    };
  }

  const cleanQuestion = await resolveReportFollowUp(asked, history);
  if (cleanQuestion === asked) return answerStandaloneQuestion(asked, effectiveCampaign);
  const response = await answerStandaloneQuestion(cleanQuestion, effectiveCampaign);
  return {
    ...response,
    question: asked,
    resolvedQuestion: cleanQuestion,
    interpretedFilters: [`Understood as: "${cleanQuestion}"`, ...response.interpretedFilters],
  };
}

async function humanizeOperationalResponse(
  question: string,
  response: ReportQaResponse
): Promise<ReportQaResponse> {
  if (!response.dataAvailable || response.needsClarification) return response;
  const rows = (response.tablePreview || []).slice(0, 6);
  const tamil = /[\u0B80-\u0BFF]/.test(question);

  // Fast path: if operationalReport already produced a full sentence (>= 50 chars) and user didn't speak Tamil, return immediately!
  if (!tamil && response.answer.length >= 50) {
    return response;
  }

  if (ENV.GEMINI_API_KEY && tamil) {
    try {
      const ai = new GoogleGenAI({ apiKey: ENV.GEMINI_API_KEY });
      const res = await ai.models.generateContent({
        model: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
        contents: JSON.stringify({
          userQuestion: question,
          rawSummary: response.answer,
          period: response.interpretedPeriod,
          sampleRows: rows,
        }),
        config: {
          systemInstruction:
            'You are CORA AI for APH Connect. Reply in Tamil script mixed with English technical words (no Tanglish) in 1 to 3 clean sentences using ONLY the provided numbers and names. No markdown asterisks.',
          temperature: 0.2,
          thinkingConfig: { thinkingBudget: 0 },
          abortSignal: AbortSignal.timeout(5000),
        },
      });
      const text = res.text?.replace(/\*\*/g, '').trim();
      if (text) return { ...response, answer: text };
    } catch {
      // fall through to deterministic sentence expansion
    }
  }

  if (rows.length > 0 && response.answer.length < 80) {
    const details = rows
      .slice(0, 3)
      .map((r) => {
        const vals = Object.entries(r)
          .filter(([k]) => k.toLowerCase() !== 'id')
          .slice(0, 3)
          .map(([, v]) => String(v));
        return vals.length > 1 ? `${vals[0]} (${vals.slice(1).join(', ')})` : vals[0] || '';
      })
      .filter(Boolean)
      .join(', ');
    const moreCount = (response.tablePreview?.length || 0) - 3;
    const base = response.answer.replace(/\.$/, '');
    return {
      ...response,
      answer: `${base} during ${response.interpretedPeriod.label}, including ${details}${
        moreCount > 0 ? `, and ${moreCount} more` : ''
      }.`,
    };
  }
  return response;
}

async function answerStandaloneQuestion(
  cleanQuestion: string,
  campaign?: { campaignId: string; title: string },
): Promise<ReportQaResponse> {

  const knownDepartments = await EmployeeModel.distinct('department');
  const plan = await planReportQuestionWithAi({
    question: cleanQuestion,
    knownDepartments,
  });

  const spec: ReportQuerySpec = plan.spec;
  if (operationalIntents.some(intent => intent === spec.intent)) {
    const opRes = await humanizeOperationalResponse(cleanQuestion, await operationalReport(cleanQuestion, spec, campaign));
    if (opRes.dataAvailable && !opRes.needsClarification && !opRes.downloadAction && (campaign || (opRes.tablePreview && opRes.tablePreview.length > 0))) {
      const qLower = cleanQuestion.toLowerCase();
      const preferredFmt = /\bpdf\b/.test(qLower)
        ? 'pdf'
        : /\b(word|docx)\b/.test(qLower)
        ? 'docx'
        : /\bcsv\b/.test(qLower)
        ? 'csv'
        : 'excel';
      const isActivityOrCreator = ['top_creators', 'creator_campaigns'].includes(spec.intent);
      opRes.downloadAction = {
        spec: isActivityOrCreator
          ? { mode: 'user_activity', format: preferredFmt }
          : {
              mode: 'single',
              format: preferredFmt,
              campaignIds: campaign ? [campaign.campaignId] : undefined,
              range: spec.dateRangePreset === 'last_month' || spec.dateRangePreset === 'last_week' ? 'custom' : spec.dateRangePreset,
              from: opRes.interpretedPeriod.fromDate || undefined,
              to: opRes.interpretedPeriod.toDate || undefined,
              department: spec.department,
              includeCharts: true,
            },
        label: `Download Report (${preferredFmt === 'docx' ? 'Word' : preferredFmt.toUpperCase()})`,
        format: preferredFmt,
      };
    }
    return opRes;
  }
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
    const bundle = await buildActivitySummaryBundle().catch(() => null);
    const topUser = bundle?.users.find((u) => u.campaignsCreated > 0);
    const topDept = bundle?.departments[0];
    const helpfulSummary = [
      topUser
        ? `Top campaign creator: **${topUser.name} (${topUser.role})** (${topUser.campaignsCreated} campaigns, creation time ${formatDurationHuman(topUser.campaignCreationSeconds)}).`
        : '',
      topDept ? `Top department: **${topDept.department}** (${topDept.campaignCount} campaigns).` : '',
      'You can ask me about any screen (Dashboard, Campaigns, Live Monitor, Employees, Reports, Settings), which login created any campaign, per-screen time spent, or export reports in PDF, Excel, Word (.docx), CSV, or JSON.',
    ]
      .filter(Boolean)
      .join(' ');
    return {
      question: cleanQuestion,
      needsClarification: false,
      dataAvailable: true,
      answer: helpfulSummary,
      interpretedPeriod,
      interpretedFilters,
      providerUsed: plan.providerUsed,
      isDemoResponse: false,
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

