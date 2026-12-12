import { GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import { ENV } from '../../config/env.js';
import { CampaignRunModel } from '../../models/CampaignRun.js';
import { RunRecipientModel } from '../../models/RunRecipient.js';
import { ShortLinkModel } from '../../models/ShortLink.js';
import { ReportChatTurn } from '../ai/aiService.js';
import { classifyFailureRule } from './ruleClassifier.js';
import { buildActivitySummaryBundle, formatDurationHuman } from './activityReportService.js';
import {
  applyRounding,
  CustomReportSpec,
  DEFAULT_COLUMNS,
  DEFAULT_FIELD_LABELS,
  ReportColumnSpec,
  ReportFieldKey,
  ReportFormat,
  RoundingMode,
  TatUnit,
} from './customReportService.js';
import { formatIstDisplay, resolveDateRange } from '../../utils/timezone.js';

export interface ActivityItemContext {
  timestampIst?: string;
  page: string;
  actionType: string;
  summary: string;
  metadata?: Record<string, unknown>;
}

export interface ReportUserContext {
  currentPage?: string;
  pageTitle?: string;
  pageState?: Record<string, unknown>;
  recentActivities?: ActivityItemContext[];
}

export interface DownloadActionSpec {
  spec: CustomReportSpec;
  label: string;
  format: ReportFormat;
}

export interface SpecialReportAiResult {
  handled: boolean;
  answer?: string;
  interpretedFilters?: string[];
  tablePreview?: Array<Record<string, string | number>>;
  downloadAction?: DownloadActionSpec;
  suggestions?: string[];
  providerUsed?: 'gemini' | 'database';
}

const VALID_FIELD_KEYS = Object.keys(DEFAULT_FIELD_LABELS) as ReportFieldKey[];

const PlannerSchema = z.object({
  intent: z.enum([
    'activity_qa',
    'campaign_status',
    'creator_attribution',
    'screen_time_activity',
    'department_campaigns',
    'app_help',
    'export_report',
    'compare_campaigns',
    'rule_root_cause',
    'standard_qa',
  ]),
  format: z.enum(['excel', 'pdf', 'docx', 'csv', 'json']).nullish(),
  campaignNames: z.array(z.string()).nullish(),
  useCurrentPageFilters: z.boolean().nullish(),
  useLastDownloadedReport: z.boolean().nullish(),
  range: z.enum(['today', 'yesterday', 'this_week', 'this_month', 'this_year', 'custom']).nullish(),
  from: z.string().nullish(),
  to: z.string().nullish(),
  department: z.string().nullish(),
  tatUnit: z.enum(['seconds', 'minutes', 'hours']).nullish(),
  roundingMode: z.enum(['round', 'ceil', 'floor', 'none']).nullish(),
  roundingDecimals: z.number().int().min(0).max(4).nullish(),
  columns: z
    .array(
      z.object({
        key: z.enum(VALID_FIELD_KEYS as [ReportFieldKey, ...ReportFieldKey[]]),
        label: z.string().min(1).max(60),
      })
    )
    .nullish(),
  directAnswer: z.string().nullish(),
});

function hasTamilScript(text: string): boolean {
  return /[\u0B80-\u0BFF]/.test(text);
}

async function resolveCampaignsByQueries(
  queries: string[],
  fallbackCampaignId?: string
): Promise<Array<{ campaignId: string; title: string; runIds: string[] }>> {
  const allRuns = await CampaignRunModel.find({})
    .sort({ createdAt: -1 })
    .select('campaignId runId title status createdAt')
    .lean();

  const byCampaign = new Map<string, { campaignId: string; title: string; runIds: string[]; latest: number }>();
  for (const r of allRuns) {
    const existing = byCampaign.get(r.campaignId);
    const ts = r.createdAt ? new Date(r.createdAt).getTime() : 0;
    if (existing) {
      existing.runIds.push(r.runId);
      if (ts > existing.latest) existing.latest = ts;
    } else {
      byCampaign.set(r.campaignId, {
        campaignId: r.campaignId,
        title: r.title,
        runIds: [r.runId],
        latest: ts,
      });
    }
  }
  const catalog = Array.from(byCampaign.values()).sort((a, b) => b.latest - a.latest);

  const matched: Array<{ campaignId: string; title: string; runIds: string[] }> = [];
  const seen = new Set<string>();

  for (const q of queries) {
    const clean = q.trim().toLowerCase();
    if (!clean) continue;
    const tokens = clean.split(/\s+/).filter((t) => t.length >= 2);
    const found =
      catalog.find((c) => c.title.toLowerCase() === clean || c.campaignId.toLowerCase() === clean) ||
      catalog.find((c) => c.title.toLowerCase().includes(clean)) ||
      catalog.find((c) => tokens.length > 0 && tokens.every((t) => c.title.toLowerCase().includes(t))) ||
      catalog.find((c) => tokens.some((t) => c.title.toLowerCase().includes(t)));
    if (found && !seen.has(found.campaignId)) {
      seen.add(found.campaignId);
      matched.push({ campaignId: found.campaignId, title: found.title, runIds: found.runIds });
    }
  }

  if (matched.length === 0 && fallbackCampaignId) {
    const fb = catalog.find((c) => c.campaignId === fallbackCampaignId);
    if (fb) matched.push({ campaignId: fb.campaignId, title: fb.title, runIds: fb.runIds });
  }

  return matched;
}

function buildQuickPreviewRows(
  recs: Array<{
    selectionNumber?: number;
    employeeId: string;
    employeeName: string;
    departmentSnapshot: string;
    designationSnapshot: string;
    normalizedPhone: string;
    maskedPhone: string;
    runId: string;
    campaignId: string;
    status: string;
    sentAt?: Date;
    deliveredAt?: Date;
    readAt?: Date;
    failedAt?: Date;
    repliedAt?: Date;
    lastErrorCode?: string;
    lastError?: string;
    failureCategory?: string;
    retryCount?: number;
    resendCount?: number;
  }>,
  titleMap: Map<string, string>,
  columns: ReportColumnSpec[],
  tatUnit: TatUnit,
  roundingMode: RoundingMode,
  decimals: number
): Array<Record<string, string | number>> {
  const calcTat = (a?: Date, b?: Date) => {
    if (!a || !b) return '-';
    const ms = new Date(b).getTime() - new Date(a).getTime();
    if (!Number.isFinite(ms) || ms < 0) return '-';
    let val = ms / 1000;
    if (tatUnit === 'minutes') val /= 60;
    else if (tatUnit === 'hours') val /= 3600;
    const rounded = applyRounding(val, roundingMode, decimals);
    return rounded !== null ? rounded : '-';
  };

  return recs.slice(0, 12).map((rec) => {
    const rule = classifyFailureRule({
      status: rec.status,
      errorCode: rec.lastErrorCode,
      lastError: rec.lastError,
      failureCategory: rec.failureCategory,
    });
    const map: Record<ReportFieldKey, string | number> = {
      selectionNumber: rec.selectionNumber ?? '',
      employeeId: rec.employeeId,
      employeeName: rec.employeeName,
      department: rec.departmentSnapshot,
      designation: rec.designationSnapshot,
      phone: rec.normalizedPhone || rec.maskedPhone,
      campaignTitle: titleMap.get(rec.runId) || rec.campaignId,
      runId: rec.runId,
      status: rec.status,
      sentAt: rec.sentAt ? formatIstDisplay(rec.sentAt) : '-',
      deliveredAt: rec.deliveredAt ? formatIstDisplay(rec.deliveredAt) : '-',
      readAt: rec.readAt ? formatIstDisplay(rec.readAt) : '-',
      failedAt: rec.failedAt ? formatIstDisplay(rec.failedAt) : '-',
      repliedAt: rec.repliedAt ? formatIstDisplay(rec.repliedAt) : '-',
      tatSentToDelivered: calcTat(rec.sentAt, rec.deliveredAt),
      tatDeliveredToRead: calcTat(rec.deliveredAt, rec.readAt),
      tatSentToRead: calcTat(rec.sentAt, rec.readAt),
      tatSentToReply: calcTat(rec.sentAt, rec.repliedAt),
      errorCode: rec.lastErrorCode || '-',
      errorReason: rec.lastError || '-',
      failureRuleOrigin: rule.originLabel,
      failureRuleName: rule.ruleName,
      failureRuleExplanation: rule.explanation,
      retryCount: rec.retryCount ?? 0,
      resendCount: rec.resendCount ?? 0,
    };
    const row: Record<string, string | number> = {};
    for (const c of columns) row[c.label] = map[c.key] ?? '';
    return row;
  });
}

function deterministicFallbackPlan(question: string, history: ReportChatTurn[] = []): z.infer<typeof PlannerSchema> | null {
  const q = question.toLowerCase();
  const prevQ = history.slice(-2).map((h) => h.question).join(' ').toLowerCase();
  const combined = `${prevQ} ${q}`;

  const isScreenTime =
    /\b(spend\s+more\s+time|spent\s+more\s+time|more\s+time\s+for\s+creating|time\s+for\s+each\s+screen|screen\s*time|which\s+screen|time\s+spent)\b/i.test(q);
  const isCreator =
    /\b(which\s+login|who\s+created|which\s+user\s+(?:has\s+|as\s+)?created|more\s+campaign|most\s+campaign|super\s*admin|created\s+the\s+campaign|created\s+a\s+campaign)\b/i.test(q) ||
    (/^(?:now\s+say|tell\s+me|who|which\s+one)\b/i.test(q.trim()) && /\b(which\s+login|who\s+created)\b/i.test(prevQ));
  const isDeptMore =
    /\b(which\s+dep(?:artment|t)\s+(?:has|as|had)\s+more\s+campaign|most\s+campaigns?\s+by\s+dep(?:artment|t)|dep(?:artment|t)\s+with\s+(?:the\s+)?most\s+campaign)\b/i.test(q);

  let format: ReportFormat = 'excel';
  if (/\bpdf\b/i.test(q)) format = 'pdf';
  else if (/\b(word|docx)\b/i.test(q)) format = 'docx';
  else if (/\bcsv\b/i.test(q)) format = 'csv';
  else if (/\bjson\b/i.test(q)) format = 'json';

  if (isScreenTime) return { intent: 'screen_time_activity', format };
  if (isCreator) return { intent: 'creator_attribution', format };
  if (isDeptMore) return { intent: 'department_campaigns', format };

  const isStatus =
    /\b(what\s+is\s+the\s+status|campai?o?gn\s+status(?:\s+report)?|status\s+of|send.*status|sent.*status|is\s+it\s+(?:sent|delivered|completed)|last\s+campaign\s+status)\b/i.test(q);
  if (isStatus) return { intent: 'campaign_status', format };

  const isActivity =
    /\b(which\s+page|what\s+page|where\s+am\s+i|what\s+did\s+i\s+(just\s+)?do|just\s+downloaded|recent\s+activity|my\s+activity|what\s+was\s+done|current\s+page)\b/i.test(q);
  if (isActivity) return { intent: 'activity_qa' };

  const wantsCompare = /\b(compar|vs\.?|versus|two\s+campaign|left\s+and\s+right|third\s+sheet|3rd\s+sheet|two\s+sheet)\b/i.test(q);
  const wantsRule = /\b(meta\s*rule|wati\s*rule|why.*less\s*deliver|why.*low\s*deliver|which\s*cause|root\s*cause|why.*failed)\b/i.test(q);
  const wantsExport = /\b(export|download|generate|create|make|give\s+me)\b.*\b(excel|xlsx|pdf|word|docx|csv|json|report|sheet)\b|\b(change\s+the?\s*column|rename\s+column|tat\s+time|round\s+the\s+time|bar\s+chart|charts)\b/i.test(q);

  if (!wantsCompare && !wantsRule && !wantsExport) {
    if (
      /\b(how\s+(?:to|do|does)\b.*\b(use|work|create|send|filter|export|dashboard|live\s*monitor|reports|settings)|explain\s+(?:the\s+)?(?:dashboard|screen|page|app)|how\s+(?:this|the)\s+(?:screen|page|dashboard|live\s*monitor|reports|settings)\s+works?|what\s+does\s+(?:this|the)\s+(?:screen|page|dashboard)\s+do)\b/i.test(
        q
      )
    ) {
      return { intent: 'app_help' };
    }
    return null;
  }

  let tatUnit: TatUnit = 'minutes';
  if (/\bsecond/i.test(q)) tatUnit = 'seconds';
  else if (/\bhour/i.test(q)) tatUnit = 'hours';

  let roundingMode: RoundingMode = 'round';
  if (/\bceil|round\s*up/i.test(q)) roundingMode = 'ceil';
  else if (/\bfloor|round\s*down/i.test(q)) roundingMode = 'floor';

  let range: 'today' | 'yesterday' | 'this_week' | 'this_month' | 'this_year' | undefined;
  if (/\btoday\b/i.test(q)) range = 'today';
  else if (/\byesterday\b/i.test(q)) range = 'yesterday';
  else if (/\bthis\s+week\b/i.test(q)) range = 'this_week';
  else if (/\bthis\s+month\b/i.test(q)) range = 'this_month';
  else if (/\bthis\s+year\b/i.test(q)) range = 'this_year';

  return {
    intent: wantsCompare ? 'compare_campaigns' : wantsRule && !wantsExport ? 'rule_root_cause' : 'export_report',
    format,
    range,
    tatUnit,
    roundingMode,
    roundingDecimals: /\binteger|whole\s*number|no\s*decimal/i.test(q) ? 0 : 1,
    useCurrentPageFilters: true,
    useLastDownloadedReport: /\b(just\s+download|last\s+report|same\s+report|same\s+date)\b/i.test(q),
  };
}

export async function handleSpecialReportRequest(params: {
  question: string;
  campaign?: { campaignId: string; title: string };
  history: ReportChatTurn[];
  userContext?: ReportUserContext;
}): Promise<SpecialReportAiResult> {
  const { question, campaign, history, userContext } = params;
  const tamilUser = hasTamilScript(question);

  if (/\b(shortlink|short\s*link|link\s*click|clicked\s+(the\s+)?link|url\s+click)\b/i.test(question)) {
    const scopeCampaignId = campaign?.campaignId || (userContext?.pageState?.campaignId as string | undefined);
    const links = await ShortLinkModel.find(scopeCampaignId ? { campaignId: scopeCampaignId } : {})
      .sort({ clickCount: -1, createdAt: -1 })
      .lean();
    if (links.length === 0) {
      return {
        handled: true,
        answer: scopeCampaignId
          ? 'No tracked shortlinks have been created for this campaign yet.'
          : 'No tracked shortlinks have been created yet.',
        interpretedFilters: scopeCampaignId ? [`Campaign: ${campaign?.title || scopeCampaignId}`] : ['Scope: All campaigns'],
        providerUsed: 'database',
      };
    }
    const totalClicks = links.reduce((sum, l) => sum + (l.clickCount || 0), 0);
    const details = links
      .slice(0, 5)
      .map((l) => `/s/${l.shortCode} (${l.clickCount || 0} click${(l.clickCount || 0) === 1 ? '' : 's'} to ${l.targetUrl})`)
      .join('; ');
    return {
      handled: true,
      answer: `Total tracked shortlink clicks: ${totalClicks} across ${links.length} shortlink${links.length === 1 ? '' : 's'}. Breakdown: ${details}.`,
      interpretedFilters: scopeCampaignId ? [`Campaign: ${campaign?.title || scopeCampaignId}`] : ['Scope: All campaigns'],
      providerUsed: 'database',
    };
  }

  const recentCampaigns = await CampaignRunModel.find({})
    .sort({ createdAt: -1 })
    .limit(20)
    .select('campaignId title status')
    .lean();
  const uniqueCampaignTitles = Array.from(new Set(recentCampaigns.map((c) => c.title))).slice(0, 15);

  const needsComplexNlp =
    /\b(rename|change\s+the?\s*column|column\s+name|tat|round|ceil|floor|decimal|seconds?|minutes?|hours?|same\s+date|just\s+download)\b/i.test(
      question
    );

  let plan: z.infer<typeof PlannerSchema> | null = !needsComplexNlp
    ? deterministicFallbackPlan(question, history)
    : null;

  if (!plan && ENV.GEMINI_API_KEY) {
    try {
      const ai = new GoogleGenAI({ apiKey: ENV.GEMINI_API_KEY });
      const systemPrompt = `You are CORA AI, the intelligent assistant for APH Connect (Adhiparasakthi Hospitals / MAPIMS WhatsApp Utility Broadcast Platform).
You know the user's current page, live page state, recent activity log, screen-time logs, campaign creators, departments, and conversation history.
NEVER say "not available" or "I don't have knowledge" when the user asks a doubt about Dashboard, Campaigns, Live Monitor, Employee Directory, Reports, Settings, or any APH Connect feature!
IMPORTANT STYLE RULE: Always write directAnswer in clean, natural, proper sentences. Do NOT use markdown asterisks (**), pipes (|), or decorative symbols.

APH Connect Platform Knowledge:
- Logins/Roles: Super Admin, HR, MS, MD.
- Dashboard (/dashboard): Shows KPI cards (Total Campaigns, Sent, Delivered, Read, Failed, Replies), Activity Bar Chart, and Department Bar Chart for the selected date range.
- Campaigns (/campaigns) & Create Campaign (/campaigns/new): AI drafts strict Meta UTILITY templates (with optional PDF/Image/Video media upload & AI relevance check, URL utility protection, Chaitra Tamil+English voice input/TTS, 1,046 real employees across 53 departments, range selection like 1-50, and scheduled/instant send).
- Live Monitor (/live): Shows active, queued, scheduled, and today-completed runs in Asia/Kolkata IST; completed runs roll over into Reports after midnight IST.
- Employee Directory (/employees): 1,046 employees (Teaching & Non-Teaching) with Phone No., department, designation, and opt-out status.
- Reports (/reports): Live metrics, date/department/campaign filters, recipient table with Resend, and CORA AI custom exports (Excel, PDF, Word/docx, CSV, JSON) with custom columns, TAT rounding, charts, 2-campaign comparison, and Meta vs WATI rule root-cause breakdown.
- Settings (/settings): Runtime info, WATI live/demo mode, and rules version.

Classify the user's message into one of:
1. "campaign_status": User asks about the status of a campaign they sent/launched or the latest campaign (e.g., "what is the status?", "the campaign you sent what is the status?").
2. "creator_attribution": User asks which login/user created a campaign (Super Admin, HR, MD, MS), or which user created the most campaigns.
3. "screen_time_activity": User asks who spent more time creating campaigns, time spent on each screen, or wants a user activity / screen-time report in pdf, excel, word (docx), or csv.
4. "department_campaigns": User asks which department has more campaigns / most campaigns.
5. "activity_qa": User asks what page they are on, what they just did, or what report/dates they just downloaded. Provide a clear "directAnswer".
6. "app_help": User explicitly asks how a screen or feature in APH Connect works. Provide a helpful "directAnswer".
7. "export_report": User wants to generate/download/customize a campaign report in excel, pdf, docx (word), csv, or json, rename columns, calculate TAT, or round numbers.
8. "compare_campaigns": User wants to compare 2 campaigns (Excel 3-sheet or PDF left/right with charts & Meta vs WATI rule root-cause).
9. "rule_root_cause": User asks why delivery was lower / failures and whether Meta Rules or WATI Rules caused it.
10. "standard_qa": Specific KPI / count / recipient / reply / operational query.

Available column keys for "columns":
${VALID_FIELD_KEYS.join(', ')}
- If user speaks Tamil, write "directAnswer" in Tamil script mixed with English technical words (never Tanglish).

Return ONLY valid JSON matching the schema.`;

      const contextPayload = {
        question,
        currentCampaignScope: campaign || null,
        availableCampaignTitles: uniqueCampaignTitles,
        userContext: userContext || {},
        conversationHistory: history.slice(-8),
      };

      const resp = await ai.models.generateContent({
        model: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
        contents: JSON.stringify(contextPayload),
        config: {
          systemInstruction: systemPrompt,
          responseMimeType: 'application/json',
          temperature: 0.1,
          thinkingConfig: { thinkingBudget: 0 },
          abortSignal: AbortSignal.timeout(6000),
        },
      });
      const text = resp.text?.trim() || '';
      if (text) {
        const raw = JSON.parse(text) as Record<string, unknown>;
        const cleaned: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(raw)) {
          if (v !== null && v !== undefined && v !== '') cleaned[k] = v;
        }
        const validated = PlannerSchema.safeParse(cleaned);
        if (validated.success) plan = validated.data;
      }
    } catch {
      plan = deterministicFallbackPlan(question, history);
    }
  }
  if (!plan || plan.intent === 'standard_qa') {
    const fb = deterministicFallbackPlan(question, history);
    if (fb) plan = fb;
  }

  if (!plan || plan.intent === 'standard_qa') {
    return { handled: false };
  }

  // 0. Campaign Status (overall all campaigns OR specific/latest campaign)
  if (plan.intent === 'campaign_status') {
    const matched = await resolveCampaignsByQueries(
      plan.campaignNames || [],
      campaign?.campaignId || (userContext?.pageState?.campaignId as string | undefined)
    );
    const isOverallQuery =
      /\b(overall|all|total|every|summary)\b/i.test(question) &&
      (!plan.campaignNames || plan.campaignNames.length === 0);

    if (isOverallQuery) {
      const allRuns = await CampaignRunModel.find({}).sort({ createdAt: -1 }).lean();
      if (allRuns.length === 0) {
        return {
          handled: true,
          answer: 'No campaigns have been launched or scheduled yet.',
          interpretedFilters: ['Scope: All campaigns'],
          providerUsed: 'database',
        };
      }
      const allRecs = await RunRecipientModel.find({}).lean();
      const recsByRun = new Map<string, typeof allRecs>();
      for (const r of allRecs) {
        const list = recsByRun.get(r.runId) || [];
        list.push(r);
        recsByRun.set(r.runId, list);
      }

      let totalRecipients = 0;
      let totalSent = 0;
      let totalDelivered = 0;
      let totalRead = 0;
      let totalReplied = 0;
      let totalFailed = 0;
      let totalPending = 0;
      const statusCounts = new Map<string, number>();
      const campaignLines: string[] = [];

      for (const run of allRuns) {
        statusCounts.set(run.status, (statusCounts.get(run.status) || 0) + 1);
        const recs = recsByRun.get(run.runId) || [];
        const total = recs.length || run.metrics?.totalDestinations || 0;
        const sent = recs.filter((r) => ['sent', 'delivered', 'read'].includes(r.status) || r.sentAt).length || run.metrics?.sentCount || 0;
        const delivered = recs.filter((r) => ['delivered', 'read'].includes(r.status) || r.deliveredAt).length || run.metrics?.deliveredCount || 0;
        const read = recs.filter((r) => r.status === 'read' || r.readAt).length || run.metrics?.readCount || 0;
        const failed = recs.filter((r) => r.status === 'failed').length || run.metrics?.failedCount || 0;
        const pending = recs.filter((r) => ['pending', 'dispatching', 'reconciling'].includes(r.status)).length;
        const replied = recs.filter((r) => Boolean(r.repliedAt)).length || run.metrics?.replyCount || 0;

        totalRecipients += total;
        totalSent += sent;
        totalDelivered += delivered;
        totalRead += read;
        totalReplied += replied;
        totalFailed += failed;
        totalPending += pending;

        if (sent === 0 && (run.status === 'Queued' || run.status === 'Scheduled' || pending === total)) {
          const reason = run.holdReason ? ` (${run.holdReason.replace(/_/g, ' ')})` : '';
          campaignLines.push(`"${run.title}" is ${run.status} and has not been sent yet (${total} pending${reason}).`);
        } else {
          campaignLines.push(
            `"${run.title}" is ${run.status}: ${sent} of ${total} sent, ${delivered} delivered, ${read} read, ${replied} replied, ${failed} failed.`
          );
        }
      }

      const statusSummary = Array.from(statusCounts.entries())
        .map(([st, cnt]) => `${cnt} ${st}`)
        .join(', ');

      return {
        handled: true,
        answer:
          `Overall across ${allRuns.length} campaign${allRuns.length === 1 ? '' : 's'} (${statusSummary}), there are ${totalRecipients} total recipients: ${totalSent} sent, ${totalDelivered} delivered, ${totalRead} read, ${totalReplied} replied, ${totalFailed} failed, and ${totalPending} pending.\n\n` +
          campaignLines.join(' '),
        interpretedFilters: ['Scope: All campaigns'],
        downloadAction: {
          spec: {
            mode: 'single',
            format: plan.format || 'pdf',
            campaignIds: allRuns.map((r) => r.campaignId),
            includeCharts: true,
          },
          label: `Download Overall Campaign Report (${(plan.format || 'pdf').toUpperCase()})`,
          format: plan.format || 'pdf',
        },
        providerUsed: 'database',
      };
    }

    const targetRun = matched[0]
      ? await CampaignRunModel.findOne({ campaignId: matched[0].campaignId }).sort({ createdAt: -1 }).lean()
      : await CampaignRunModel.findOne({}).sort({ createdAt: -1 }).lean();

    if (!targetRun) {
      return {
        handled: true,
        answer: 'No campaign has been sent or scheduled yet.',
        interpretedFilters: [],
        providerUsed: 'database',
      };
    }

    const recs = await RunRecipientModel.find({ runId: targetRun.runId }).lean();
    const total = recs.length || targetRun.metrics?.totalDestinations || 0;
    const sent = recs.filter((r) => ['sent', 'delivered', 'read'].includes(r.status) || r.sentAt).length || targetRun.metrics?.sentCount || 0;
    const delivered = recs.filter((r) => ['delivered', 'read'].includes(r.status) || r.deliveredAt).length || targetRun.metrics?.deliveredCount || 0;
    const read = recs.filter((r) => r.status === 'read' || r.readAt).length || targetRun.metrics?.readCount || 0;
    const failed = recs.filter((r) => r.status === 'failed').length || targetRun.metrics?.failedCount || 0;
    const pending = recs.filter((r) => ['pending', 'dispatching', 'reconciling'].includes(r.status)).length;
    const replied = recs.filter((r) => Boolean(r.repliedAt)).length || targetRun.metrics?.replyCount || 0;
    const creator = targetRun.confirmedBy?.name
      ? `${targetRun.confirmedBy.name} (${targetRun.confirmedBy.role || 'Staff'})`
      : 'Admin';
    const whenIst = formatIstDisplay(targetRun.completedAt || targetRun.actualStartedAt || targetRun.createdAt);

    return {
      handled: true,
      answer: `The latest campaign "${targetRun.title}" (launched by ${creator} at ${whenIst}) has status ${targetRun.status}. Out of ${total} recipients, ${sent} were sent, ${delivered} delivered, ${read} read, ${replied} replied, ${failed} failed, and ${pending} pending.${
        targetRun.holdReason ? ` Note: ${targetRun.holdReason}` : ''
      }`,
      interpretedFilters: [`Campaign: ${targetRun.title}`, `Status: ${targetRun.status}`],
      downloadAction: {
        spec: {
          mode: 'single',
          format: plan.format || 'pdf',
          campaignIds: [targetRun.campaignId],
          includeCharts: true,
        },
        label: `Download ${targetRun.title} Report (${(plan.format || 'pdf').toUpperCase()})`,
        format: plan.format || 'pdf',
      },
      suggestions: ['Why did messages fail?', 'Download this report in Excel', 'Who read this campaign?'],
      providerUsed: 'database',
    };
  }

  // 0A. Campaign Creator & Login Attribution (Super Admin / HR / MS / MD)
  if (plan.intent === 'creator_attribution') {
    const activityBundle = await buildActivitySummaryBundle();
    const matched = await resolveCampaignsByQueries(
      plan.campaignNames || [],
      campaign?.campaignId || (userContext?.pageState?.campaignId as string | undefined)
    );
    const fmt: ReportFormat = plan.format || 'excel';

    if (matched.length === 1 && /\b(this|the)\s+campaign\b/i.test(question) || (plan.campaignNames && plan.campaignNames.length === 1 && matched[0])) {
      const c = activityBundle.campaigns.find((x) => x.campaignId === matched[0].campaignId);
      if (c) {
        return {
          handled: true,
          answer: `The ${c.title} campaign was created by ${c.creatorName} (${c.creatorRole} login, ${c.creatorEmail}) on ${c.createdAtIst}. Its current status is ${c.status}.`,
          interpretedFilters: [`Campaign: ${c.title}`, `Creator Role: ${c.creatorRole}`],
          downloadAction: {
            spec: { mode: 'user_activity', format: fmt },
            label: `Download Login Report (${fmt === 'docx' ? 'Word' : fmt.toUpperCase()})`,
            format: fmt,
          },
          providerUsed: 'database',
        };
      }
    }

    const activeCreators = activityBundle.users.filter((u) => u.campaignsCreated > 0 || u.campaignsLaunched > 0);
    const rankingSentences = activeCreators.map((u) => {
      const roleTag = u.name.toLowerCase() === u.role.toLowerCase() ? u.role : `${u.name} (${u.role})`;
      const examples = u.campaignTitles.length ? `, including ${u.campaignTitles.slice(0, 3).join(', ')}` : '';
      return `${roleTag} created ${u.campaignsCreated} campaigns and launched ${u.campaignsLaunched}${examples}.`;
    });
    const recentCampLines = activityBundle.campaigns
      .slice(0, 6)
      .map((c) => `${c.title} was created by ${c.creatorName} (${c.creatorRole}) and is currently ${c.status}.`);

    const topUser = activityBundle.users.find((u) => u.campaignsCreated > 0);
    const topLabel = topUser
      ? topUser.name.toLowerCase() === topUser.role.toLowerCase()
        ? topUser.role
        : `${topUser.name} (${topUser.role})`
      : '';
    return {
      handled: true,
      answer: `${
        topUser
          ? `${topLabel} has created the most campaigns with ${topUser.campaignsCreated} campaigns in total.\n\n`
          : 'No campaigns have been created yet.\n\n'
      }${rankingSentences.length ? `${rankingSentences.join('\n')}\n\n` : ''}${recentCampLines.length ? `Recent campaigns:\n${recentCampLines.join('\n')}` : ''}`.trim(),
      interpretedFilters: ['Scope: All Logins (Super Admin, HR, MS, MD)'],
      tablePreview: activityBundle.campaigns.slice(0, 12).map((c) => ({
        Campaign: c.title,
        'Created By': c.creatorName,
        'Login Role': c.creatorRole,
        Status: c.status,
        'Created At': c.createdAtIst,
      })),
      downloadAction: {
        spec: { mode: 'user_activity', format: fmt },
        label: `Download Login Attribution (${fmt === 'docx' ? 'Word' : fmt.toUpperCase()})`,
        format: fmt,
      },
      suggestions: ['Download in Word (.docx)', 'Download in PDF', 'Who spent more time creating campaigns?'],
      providerUsed: 'database',
    };
  }

  // 0B. Screen Time & Campaign Creation Time Spent
  if (plan.intent === 'screen_time_activity') {
    const activityBundle = await buildActivitySummaryBundle();
    const fmt: ReportFormat = plan.format || 'pdf';
    const sortedByTime = [...activityBundle.users].sort(
      (a, b) => b.campaignCreationSeconds - a.campaignCreationSeconds || b.totalScreenSeconds - a.totalScreenSeconds
    );
    const activeUsers = sortedByTime.filter((u) => u.campaignCreationSeconds > 0 || u.totalScreenSeconds > 0);
    const inactiveUsers = sortedByTime.filter((u) => u.campaignCreationSeconds === 0 && u.totalScreenSeconds === 0);

    const top = activeUsers[0] || sortedByTime[0];
    const topLabel = top
      ? top.name.toLowerCase() === top.role.toLowerCase()
        ? top.role
        : `${top.name} (${top.role})`
      : '';

    const activeSentences = activeUsers.map((u) => {
      const label = u.name.toLowerCase() === u.role.toLowerCase() ? u.role : `${u.name} (${u.role})`;
      const screenText = u.screens.length
        ? ` Across individual screens, they spent ${u.screens.map((s) => `${formatDurationHuman(s.seconds)} on ${s.screen}`).join(', ')}.`
        : '';
      return `${label} spent ${formatDurationHuman(u.campaignCreationSeconds)} creating campaigns and ${formatDurationHuman(u.totalScreenSeconds)} in total across the app.${screenText}`;
    });

    const inactiveSentence = inactiveUsers.length
      ? `${inactiveUsers.map((u) => (u.name.toLowerCase() === u.role.toLowerCase() ? u.role : `${u.name} (${u.role})`)).join(', ')} have not recorded any screen activity yet.`
      : '';

    return {
      handled: true,
      answer: [
        top && (top.campaignCreationSeconds > 0 || top.totalScreenSeconds > 0)
          ? `${topLabel} spent the most time creating campaigns (${formatDurationHuman(top.campaignCreationSeconds)}), with ${formatDurationHuman(top.totalScreenSeconds)} total time in the application.`
          : 'No screen-time activity has been recorded yet.',
        activeSentences.join('\n\n'),
        inactiveSentence,
      ]
        .filter(Boolean)
        .join('\n\n'),
      interpretedFilters: ['Metric: Screen Time & Campaign Creation Duration'],
      tablePreview: sortedByTime.map((u) => ({
        User: u.name,
        Role: u.role,
        'Campaigns Created': u.campaignsCreated,
        'Creation Time': formatDurationHuman(u.campaignCreationSeconds),
        'Total Screen Time': formatDurationHuman(u.totalScreenSeconds),
        Screens: u.screens.map((s) => `${s.screen} (${formatDurationHuman(s.seconds)})`).join(', ') || '-',
      })),
      downloadAction: {
        spec: { mode: 'user_activity', format: fmt },
        label: `Download Screen-Time Report (${fmt === 'docx' ? 'Word' : fmt.toUpperCase()})`,
        format: fmt,
      },
      suggestions: ['Download as Word (.docx)', 'Download as Excel', 'Download as CSV'],
      providerUsed: 'database',
    };
  }

  // 0C. Which Department Has More Campaigns
  if (plan.intent === 'department_campaigns') {
    const activityBundle = await buildActivitySummaryBundle();
    const fmt: ReportFormat = plan.format || 'excel';
    const topDept = activityBundle.departments[0];
    const lines = activityBundle.departments
      .slice(0, 10)
      .map((d) => `${d.department} had ${d.campaignCount} campaigns reaching ${d.totalRecipients} target recipients.`);

    return {
      handled: true,
      answer: topDept
        ? `${topDept.department} has the most campaigns with ${topDept.campaignCount} campaigns and ${topDept.totalRecipients} target recipients.\n\n${lines.join('\n')}`
        : 'No launched campaigns with department breakdowns were found yet.',
      interpretedFilters: ['Metric: Campaigns per Department'],
      tablePreview: activityBundle.departments.slice(0, 12).map((d) => ({
        Department: d.department,
        Campaigns: d.campaignCount,
        'Target Recipients': d.totalRecipients,
      })),
      downloadAction: {
        spec: { mode: 'user_activity', format: fmt },
        label: `Download Department Report (${fmt === 'docx' ? 'Word' : fmt.toUpperCase()})`,
        format: fmt,
      },
      providerUsed: 'database',
    };
  }

  // 0D. App Help / Dashboard / Screen Doubts (never say "not available")
  if (plan.intent === 'app_help') {
    const page = userContext?.pageTitle || 'APH Connect';
    return {
      handled: true,
      answer:
        plan.directAnswer ||
        `You are currently viewing the ${page} screen. Here is how each section works:\n\nDashboard shows your campaign KPI totals (Sent, Delivered, Read, Failed, and Replies), along with daily activity and department charts for the selected date range.\n\nCampaigns and Create Campaign let you draft Meta Utility templates with AI, attach PDFs, images, or videos, check links for Utility compliance, select employees across 53 departments, and send immediately or schedule.\n\nLive Monitor tracks active, queued, scheduled, and today's completed runs in IST before they roll into Reports after midnight.\n\nReports lets you filter by date range, department, or campaign, resend failed messages, and export custom PDF, Excel, Word, CSV, or JSON reports with charts, TAT rounding, and Meta vs WATI rule comparisons.`,
      interpretedFilters: [`Screen: ${page}`],
      providerUsed: plan.directAnswer ? 'gemini' : 'database',
    };
  }

  // 1. User Activity & Page Awareness Q&A
  if (plan.intent === 'activity_qa') {
    const page = userContext?.pageTitle || userContext?.currentPage || 'Unknown page';
    const recent = (userContext?.recentActivities || []).slice(0, 5);
    const fallbackText = tamilUser
      ? `நீங்க இப்போ **${page}** (${userContext?.currentPage || '/'}) page-ல இருக்கீங்க.\n\n**உங்க சமீபத்திய actions:**\n${
          recent.length
            ? recent.map((a, i) => `${i + 1}. ${a.summary}${a.timestampIst ? ` (${a.timestampIst})` : ''}`).join('\n')
            : 'இப்போதைக்கு recent actions எதுவும் record ஆகல.'
        }`
      : `You are currently on **${page}** (${userContext?.currentPage || '/'}).\n\n**Your recent activity:**\n${
          recent.length
            ? recent.map((a, i) => `${i + 1}. ${a.summary}${a.timestampIst ? ` (${a.timestampIst})` : ''}`).join('\n')
            : 'No recent actions recorded yet in this session.'
        }`;

    return {
      handled: true,
      answer: plan.directAnswer || fallbackText,
      interpretedFilters: [
        `Current Page: ${page}`,
        ...(recent[0] ? [`Last Action: ${recent[0].summary}`] : []),
      ],
      providerUsed: plan.directAnswer ? 'gemini' : 'database',
    };
  }

  // Inherit filters from last downloaded report or current page if requested
  const lastDownload = (userContext?.recentActivities || []).find((a) => a.actionType === 'download_report');
  const pageState = userContext?.pageState || {};
  const inheritedFrom =
    plan.from ||
    (plan.useLastDownloadedReport ? (lastDownload?.metadata?.from as string | undefined) : undefined) ||
    (plan.useCurrentPageFilters ? (pageState.from as string | undefined) : undefined);
  const inheritedTo =
    plan.to ||
    (plan.useLastDownloadedReport ? (lastDownload?.metadata?.to as string | undefined) : undefined) ||
    (plan.useCurrentPageFilters ? (pageState.to as string | undefined) : undefined);
  const inheritedRange =
    plan.range ||
    (inheritedFrom && inheritedTo ? 'custom' : undefined) ||
    (plan.useLastDownloadedReport ? (lastDownload?.metadata?.range as string | undefined) : undefined) ||
    (plan.useCurrentPageFilters ? (pageState.range as string | undefined) : undefined) ||
    'this_month';

  const matchedCampaigns = await resolveCampaignsByQueries(
    plan.campaignNames || [],
    campaign?.campaignId || (pageState.campaignId as string | undefined)
  );

  // 2. Comparison or Rule Root-Cause Analysis
  if (plan.intent === 'compare_campaigns' || plan.intent === 'rule_root_cause') {
    let targetCampaigns = matchedCampaigns;
    if (plan.intent === 'compare_campaigns' && targetCampaigns.length < 2) {
      // Pick the latest 2 distinct campaigns if user didn't name both
      const allRuns = await CampaignRunModel.find({}).sort({ createdAt: -1 }).select('campaignId title runId').lean();
      const map = new Map<string, { campaignId: string; title: string; runIds: string[] }>();
      for (const r of allRuns) {
        const cur = map.get(r.campaignId);
        if (cur) cur.runIds.push(r.runId);
        else map.set(r.campaignId, { campaignId: r.campaignId, title: r.title, runIds: [r.runId] });
      }
      for (const c of map.values()) {
        if (targetCampaigns.length >= 2) break;
        if (!targetCampaigns.some((t) => t.campaignId === c.campaignId)) targetCampaigns.push(c);
      }
    }

    if (targetCampaigns.length === 0) {
      return {
        handled: true,
        answer: 'No launched campaigns were found to analyze or compare yet.',
        interpretedFilters: [],
        providerUsed: 'database',
      };
    }

    // Compute Meta vs WATI rule summary for immediate chat explanation
    const summaries: string[] = [];
    for (const tc of targetCampaigns.slice(0, 2)) {
      const recs = await RunRecipientModel.find({ runId: { $in: tc.runIds } }).lean();
      const delivered = recs.filter((r) => ['delivered', 'read'].includes(r.status) || r.deliveredAt).length;
      const failedRecs = recs.filter((r) => r.status === 'failed');
      let metaCount = 0;
      let watiCount = 0;
      let otherCount = 0;
      const topRules = new Map<string, number>();
      for (const fr of failedRecs) {
        const c = classifyFailureRule({
          status: fr.status,
          errorCode: fr.lastErrorCode,
          lastError: fr.lastError,
          failureCategory: fr.failureCategory,
        });
        if (c.origin === 'META_RULE') metaCount += 1;
        else if (c.origin === 'WATI_RULE') watiCount += 1;
        else otherCount += 1;
        const rk = `[${c.originLabel}] ${c.ruleName}`;
        topRules.set(rk, (topRules.get(rk) || 0) + 1);
      }
      const rate = recs.length ? Math.round((delivered / recs.length) * 1000) / 10 : 0;
      const ruleText = Array.from(topRules.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([k, v]) => `  - ${k}: **${v}**`)
        .join('\n');
      summaries.push(
        `**${tc.title}**: ${delivered}/${recs.length} delivered (**${rate}%**), Failed: **${failedRecs.length}** (Meta Rules: ${metaCount}, WATI Rules: ${watiCount}, Other: ${otherCount})${ruleText ? `\n${ruleText}` : ''}`
      );
    }

    const format: ReportFormat = plan.format || 'pdf';
    const isComparison = plan.intent === 'compare_campaigns' && targetCampaigns.length >= 2;
    const spec: CustomReportSpec = {
      mode: isComparison ? 'comparison' : 'single',
      format,
      campaignIds: targetCampaigns.slice(0, 2).map((c) => c.campaignId),
      columns: plan.columns || DEFAULT_COLUMNS,
      tatUnit: plan.tatUnit || 'minutes',
      roundingMode: plan.roundingMode || 'round',
      roundingDecimals: plan.roundingDecimals ?? 1,
      includeCharts: true,
    };

    const answerText = isComparison
      ? `${tamilUser ? 'ரெண்டு campaign-ஓட comparison & Meta vs WATI rule analysis ready:' : 'Here is the comparison & Meta vs WATI rule root-cause breakdown:'}\n\n${summaries.join('\n\n')}\n\n${
          format === 'excel'
            ? 'Excel file-ல **Sheet 1 (Campaign A)**, **Sheet 2 (Campaign B)**, **Sheet 3 (Comparison + Meta vs WATI Root-Cause)** ready-ஆ இருக்கு — கீழ உள்ள button-ஐ click பண்ணி download பண்ணுங்க!'
            : 'PDF file-ல **Left & Right side-by-side comparison**, **Visual Bar Charts**, & **Meta vs WATI Rule cause report** ready-ஆ இருக்கு — கீழ உள்ள button-ஐ click பண்ணி download பண்ணுங்க!'
        }`
      : `${summaries.join('\n\n')}\n\nDetailed ${format.toUpperCase()} report (with charts & rule breakdown) கீழ உள்ள button-ல download பண்ணிக்கலாம்.`;

    return {
      handled: true,
      answer: answerText,
      interpretedFilters: [
        `Mode: ${isComparison ? '2-Campaign Comparison' : 'Root-Cause Report'}`,
        `Format: ${format.toUpperCase()}`,
        `Campaigns: ${targetCampaigns.slice(0, 2).map((c) => c.title).join(' vs ')}`,
      ],
      downloadAction: {
        spec,
        label: `Download ${isComparison ? 'Comparison ' : ''}${format.toUpperCase()} Report`,
        format,
      },
      suggestions:
        format === 'pdf'
          ? ['Download this comparison in Excel (3 sheets)', 'Round TAT time to whole minutes']
          : ['Download this comparison in PDF (Left vs Right + Charts)', 'Why did Meta rules block these messages?'],
      providerUsed: 'gemini',
    };
  }

  // 3. Custom Single / Date-Range Report Export
  const format: ReportFormat = plan.format || 'excel';
  const tatUnit: TatUnit = plan.tatUnit || 'minutes';
  const roundingMode: RoundingMode = plan.roundingMode || 'round';
  const roundingDecimals = plan.roundingDecimals ?? 1;
  const columns = plan.columns && plan.columns.length > 0 ? plan.columns : DEFAULT_COLUMNS;

  const spec: CustomReportSpec = {
    mode: 'single',
    format,
    campaignIds: matchedCampaigns.length > 0 ? [matchedCampaigns[0].campaignId] : undefined,
    range: inheritedRange || undefined,
    from: inheritedFrom || undefined,
    to: inheritedTo || undefined,
    department: plan.department || undefined,
    columns,
    tatUnit,
    roundingMode,
    roundingDecimals,
    includeCharts: true,
  };

  // Build quick preview rows for chat table
  let previewQuery: Record<string, unknown> = {};
  if (spec.campaignIds && spec.campaignIds.length > 0) {
    previewQuery = { campaignId: { $in: spec.campaignIds } };
  } else {
    const resolved = resolveDateRange({ range: spec.range, from: spec.from, to: spec.to });
    previewQuery = { createdAt: { $gte: resolved.startUtc, $lte: resolved.endUtc } };
  }
  const previewRuns = await CampaignRunModel.find(previewQuery).sort({ createdAt: -1 }).limit(10).lean();
  const titleMap = new Map(previewRuns.map((r) => [r.runId, r.title]));
  const previewRecs =
    previewRuns.length > 0
      ? await RunRecipientModel.find({
          runId: { $in: previewRuns.map((r) => r.runId) },
          ...(spec.department ? { departmentSnapshot: new RegExp(`^${spec.department}$`, 'i') } : {}),
        })
          .sort({ selectionNumber: 1 })
          .limit(12)
          .lean()
      : [];

  const tablePreview = buildQuickPreviewRows(previewRecs, titleMap, columns, tatUnit, roundingMode, roundingDecimals);

  return {
    handled: true,
    answer: tamilUser
      ? `உங்க custom **${format.toUpperCase()}** report ready! Columns: **${columns.map((c) => c.label).join(', ')}** (TAT unit: **${tatUnit}**, rounding: **${roundingMode}** ${roundingDecimals} decimals). கீழ உள்ள button-ஐ click பண்ணி download பண்ணுங்க!`
      : `Your custom **${format.toUpperCase()}** report is ready with columns **${columns.map((c) => c.label).join(', ')}** (TAT in **${tatUnit}**, rounding: **${roundingMode}** to ${roundingDecimals} decimals). Click the download button below!`,
    interpretedFilters: [
      `Format: ${format.toUpperCase()}`,
      `TAT Unit: ${tatUnit} (${roundingMode}, ${roundingDecimals} dec)`,
      ...(matchedCampaigns[0] ? [`Campaign: ${matchedCampaigns[0].title}`] : [`Period: ${inheritedRange}${inheritedFrom ? ` (${inheritedFrom} to ${inheritedTo})` : ''}`]),
      ...(spec.department ? [`Department: ${spec.department}`] : []),
    ],
    tablePreview,
    downloadAction: {
      spec,
      label: `Download Custom ${format.toUpperCase()} Report`,
      format,
    },
    suggestions: ['Export as PDF with bar charts', 'Export as CSV', 'Round TAT time to whole minutes'],
    providerUsed: 'gemini',
  };
}
