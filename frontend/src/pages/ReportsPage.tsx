import React, { useCallback, useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Activity, AlertTriangle, Pause, Play, RefreshCw, Sparkles, Users, X } from 'lucide-react';
import { apiFetch } from '../api/client';
import { DashboardReportData, DateRangePreset, LiveMonitorRunRow, ReportRunRow } from '../types';
import { DateToolbar } from '../components/DateToolbar';

interface QaAnswer {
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

interface RunRecipientOutcome {
  recipientRecordId: string;
  selectionNumber: number;
  employeeId: string;
  employeeName: string;
  department: string;
  designation: string;
  maskedPhone: string;
  status: string;
  sentAtIst: string;
  deliveredAtIst: string;
  readAtIst: string;
  failedAtIst: string;
  repliedAtIst: string;
  lastErrorCode?: string;
  failureCategory?: string;
  lastError?: string;
  replyText?: string;
}

interface ExcludedRecipientEntry {
  employeeId: string;
  selectionNumber: number;
  name: string;
  department: string;
  reason: 'opted_out' | 'inactive' | 'invalid_number' | 'duplicate_phone';
}

interface RunFailureBreakdownItem {
  reason: string;
  category: string;
  count: number;
}

interface SelectedRunDetails {
  runId: string;
  campaignId: string;
  title: string;
  status: string;
  holdReason?: string;
  providerTemplateName?: string;
  providerTemplateStatus?: string;
  actionableError?: string;
  metrics: {
    totalDestinations: number;
    sentCount: number;
    deliveredCount: number;
    readCount: number;
    failedCount: number;
    replyCount: number;
  };
}

function exclusionLabel(reason: ExcludedRecipientEntry['reason']): string {
  switch (reason) {
    case 'opted_out':
      return 'Opted out from WhatsApp broadcasts';
    case 'inactive':
      return 'Inactive staff profile';
    case 'invalid_number':
      return 'Invalid phone format (not a valid WhatsApp mobile number)';
    case 'duplicate_phone':
      return 'Duplicate shared phone number (collapsed)';
    default:
      return reason;
  }
}

function runStatusBadgeStyle(status: string, holdReason?: string): string {
  if (status === 'Completed') return 'bg-[#E2F0ED] text-[#074742] border-[#A6CBC4]';
  if (status === 'Needs attention') return 'bg-[#FDF0F0] text-[#B43838] border-[#EBC7C7]';
  if (status === 'Partially failed') return 'bg-[#FEF7EC] text-[#9A5B13] border-[#F3D9B1]';
  if (status === 'Queued' && holdReason === 'awaiting_template_approval') {
    return 'bg-[#FEF7EC] text-[#9A5B13] border-[#E9CA92]';
  }
  if (status === 'Sending' || status === 'Queued') return 'bg-[#EFF6FF] text-[#1D4ED8] border-[#BFDBFE]';
  return 'bg-[#E7F0EE] text-[#445C59] border-[#CDDDD9]';
}

const VALID_RANGES: DateRangePreset[] = [
  'today',
  'yesterday',
  'this_week',
  'this_month',
  'this_year',
  'custom',
];

const QUICK_REPORT_PROMPTS = [
  'Which department received the most messages this month?',
  'Summarize sent, read, failed, and reply totals for this month.',
  'Which campaigns had failed deliveries?',
];

export function ReportsPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const rawRange = (searchParams.get('range') || 'this_month') as DateRangePreset;
  const rangeParam: DateRangePreset = VALID_RANGES.includes(rawRange) ? rawRange : 'this_month';
  const fromParam = searchParams.get('from') || '';
  const toParam = searchParams.get('to') || '';
  const deptParam = searchParams.get('department') || '';

  const [report, setReport] = useState<DashboardReportData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [liveAutoRefresh, setLiveAutoRefresh] = useState(true);
  const [lastSyncedAt, setLastSyncedAt] = useState('');
  const [reusingRunId, setReusingRunId] = useState<string | null>(null);

  // Ask about reports state
  const [qaInput, setQaInput] = useState('');
  const [qaLoading, setQaLoading] = useState(false);
  const [qaError, setQaError] = useState('');
  const [qaAnswer, setQaAnswer] = useState<QaAnswer | null>(null);

  // Run drilldown state
  const [selectedRun, setSelectedRun] = useState<SelectedRunDetails | null>(null);
  const [drilldownRecipients, setDrilldownRecipients] = useState<RunRecipientOutcome[]>([]);
  const [drilldownExclusions, setDrilldownExclusions] = useState<ExcludedRecipientEntry[]>([]);
  const [drilldownFailureBreakdown, setDrilldownFailureBreakdown] = useState<RunFailureBreakdownItem[]>([]);
  const [drilldownFilter, setDrilldownFilter] = useState<string>('all');
  const [drilldownLoading, setDrilldownLoading] = useState(false);

  const fetchReportData = useCallback(
    async (silent = false) => {
      if (!silent) {
        setLoading(true);
        setError('');
      }
      try {
        const qs = new URLSearchParams();
        qs.set('range', rangeParam);
        if (rangeParam === 'custom' && fromParam && toParam) {
          qs.set('from', fromParam);
          qs.set('to', toParam);
        }
        if (deptParam) qs.set('department', deptParam);

        const res = await apiFetch<{ success: boolean } & DashboardReportData>(
          `/reports?${qs.toString()}`
        );
        setReport(res);
        setLastSyncedAt(
          new Date().toLocaleTimeString('en-IN', {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            timeZone: 'Asia/Kolkata',
          })
        );
      } catch (err) {
        if (!silent) setError(err instanceof Error ? err.message : 'Unable to load reports.');
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [rangeParam, fromParam, toParam, deptParam]
  );

  useEffect(() => {
    void fetchReportData(false);
  }, [fetchReportData]);

  useEffect(() => {
    if (!liveAutoRefresh) return;
    const timer = setInterval(() => {
      void fetchReportData(true);
    }, 4000);
    return () => clearInterval(timer);
  }, [liveAutoRefresh, fetchReportData]);

  function updateFilters(updates: {
    range?: DateRangePreset;
    from?: string;
    to?: string;
    department?: string;
  }) {
    const next = new URLSearchParams(searchParams);
    if (updates.range) {
      next.set('range', updates.range);
      if (updates.range === 'custom' && updates.from && updates.to) {
        next.set('from', updates.from);
        next.set('to', updates.to);
      } else {
        next.delete('from');
        next.delete('to');
      }
    }
    if (updates.department !== undefined) {
      if (updates.department) next.set('department', updates.department);
      else next.delete('department');
    }
    next.delete('campaignId');
    setSearchParams(next);
  }

  async function handleAskSubmit(e?: React.FormEvent, overrideQ?: string) {
    if (e) e.preventDefault();
    const q = (overrideQ ?? qaInput).trim();
    if (!q || qaLoading) return;
    if (overrideQ) setQaInput(overrideQ);

    setQaLoading(true);
    setQaError('');
    try {
      const res = await apiFetch<{ success: boolean } & QaAnswer>('/reports/ask', {
        method: 'POST',
        body: JSON.stringify({ question: q }),
      });
      setQaAnswer(res);
    } catch (err) {
      setQaError(err instanceof Error ? err.message : 'Unable to process report question.');
    } finally {
      setQaLoading(false);
    }
  }

  const fetchRunDrilldown = useCallback(async (runId: string, silent = false) => {
    if (!silent) setDrilldownLoading(true);
    try {
      const res = await apiFetch<{
        run: SelectedRunDetails;
        recipients: RunRecipientOutcome[];
        exclusionsSummary?: ExcludedRecipientEntry[];
        failureBreakdown?: RunFailureBreakdownItem[];
      }>(`/reports/runs/${encodeURIComponent(runId)}`);
      setSelectedRun(res.run);
      setDrilldownRecipients(res.recipients || []);
      setDrilldownExclusions(res.exclusionsSummary || []);
      setDrilldownFailureBreakdown(res.failureBreakdown || []);
    } catch (err) {
      if (!silent) setError(err instanceof Error ? err.message : 'Unable to load recipient outcomes.');
    } finally {
      if (!silent) setDrilldownLoading(false);
    }
  }, []);

  async function openRunDrilldown(run: ReportRunRow | LiveMonitorRunRow) {
    setDrilldownFilter('all');
    setDrilldownRecipients([]);
    setDrilldownExclusions([]);
    setDrilldownFailureBreakdown([]);
    setSelectedRun({
      runId: run.runId,
      campaignId: run.campaignId,
      title: run.title,
      status: run.status,
      holdReason: 'holdReason' in run ? run.holdReason : undefined,
      providerTemplateName: 'providerTemplateName' in run ? run.providerTemplateName : undefined,
      providerTemplateStatus: 'providerTemplateStatus' in run ? run.providerTemplateStatus : undefined,
      actionableError: 'actionableError' in run ? run.actionableError : undefined,
      metrics: 'metrics' in run
        ? run.metrics
        : {
            totalDestinations: run.totalDestinations,
            sentCount: run.sent,
            deliveredCount: run.delivered ?? 0,
            readCount: run.read,
            failedCount: run.failed,
            replyCount: run.replies,
          },
    });
    await fetchRunDrilldown(run.runId, false);
  }

  useEffect(() => {
    if (!selectedRun || !liveAutoRefresh) return;
    const timer = setInterval(() => {
      void fetchRunDrilldown(selectedRun.runId, true);
    }, 4000);
    return () => clearInterval(timer);
  }, [selectedRun?.runId, liveAutoRefresh, fetchRunDrilldown]);

  async function handleReuseTemplateForNewRecipients(campaignId: string, runId: string) {
    if (reusingRunId) return;
    setReusingRunId(runId);
    try {
      const res = await apiFetch<{ draft: { draftId: string } }>('/drafts', {
        method: 'POST',
        body: JSON.stringify({
          mode: 'use_again',
          sourceCampaignId: campaignId,
          sourceRunId: runId,
          clearRecipients: true,
        }),
      });
      navigate(`/campaigns/draft/${res.draft.draftId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reuse campaign template.');
    } finally {
      setReusingRunId(null);
    }
  }

  const kpis = report?.kpis;
  const sentTotal = kpis?.messagesSent ?? 0;
  const deliveredTotal = kpis?.messagesDelivered ?? 0;
  const deliveredPct = sentTotal > 0 ? Math.round((deliveredTotal / sentTotal) * 100) : 0;
  const readPct = sentTotal > 0 ? Math.round(((kpis?.messagesRead ?? 0) / sentTotal) * 100) : 0;
  const failedTotal = kpis?.messagesFailed ?? 0;
  const replyPct = sentTotal > 0 ? Math.round(((kpis?.repliesReceived ?? 0) / sentTotal) * 100) : 0;

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="page-title">Reports</h1>
          <p className="text-[14px] text-[#56645C] mt-1">
            Live delivery monitoring, failure diagnostics, department breakdowns, and natural-language analytics.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center gap-2 text-[12.5px] font-medium text-[#074742] bg-[#E2F0ED] border border-[#A6CBC4] rounded-full shadow-sm px-3 py-1.5 tabular-nums">
            <span
              className={`w-2 h-2 rounded-full ${liveAutoRefresh ? 'bg-[#074742] animate-pulse' : 'bg-[#8A968F]'}`}
              aria-hidden="true"
            />
            <span>{liveAutoRefresh ? 'Live monitoring (4s)' : 'Live paused'}</span>
            {lastSyncedAt && <span className="text-[#445C59]">· {lastSyncedAt}</span>}
          </div>
          <button
            type="button"
            onClick={() => setLiveAutoRefresh((v) => !v)}
            className="btn-secondary h-8 px-3 text-[12.5px]"
          >
            {liveAutoRefresh ? <Pause className="w-3.5 h-3.5" aria-hidden="true" /> : <Play className="w-3.5 h-3.5" aria-hidden="true" />}
            {liveAutoRefresh ? 'Pause live' : 'Resume live'}
          </button>
          <button
            type="button"
            onClick={() => void fetchReportData(false)}
            className="btn-secondary h-8 px-3 text-[12.5px]"
            aria-label="Refresh reports now"
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            Refresh
          </button>
          <div className="text-[12.5px] font-medium text-[#526663] bg-white border border-[#D8E3E0] rounded-full shadow-sm px-3.5 py-1.5 tabular-nums">
            Asia/Kolkata (IST)
          </div>
        </div>
      </header>

      {/* Date Range Toolbar + Scoped Filters */}
      <div className="space-y-3">
        <DateToolbar
          preset={rangeParam}
          fromDate={fromParam}
          toDate={toParam}
          onChange={(next) => updateFilters({ range: next.range, from: next.from, to: next.to })}
        />

        <div className="ops-card px-4 py-3.5 flex flex-wrap items-center gap-4">
          <div className="flex items-center gap-2">
            <label htmlFor="report-campaign-filter" className="text-[13px] font-medium text-[#56645C]">
              Campaign
            </label>
            <select
              id="report-campaign-filter"
              value={report?.filters?.campaigns[0]?.campaignId ?? ''}
              disabled
              className="field h-9 px-3 text-[13px]"
            >
              {report?.filters?.campaigns.length ? report.filters.campaigns.map((campaign) => (
                <option key={campaign.campaignId} value={campaign.campaignId}>{campaign.title}</option>
              )) : <option value="">Pongal Celebration</option>}
            </select>
          </div>

          <div className="flex items-center gap-2">
            <label htmlFor="report-dept-filter" className="text-[13px] font-medium text-[#56645C]">
              Department
            </label>
            <select
              id="report-dept-filter"
              value={deptParam}
              onChange={(e) => updateFilters({ department: e.target.value })}
              className="field h-9 px-3 text-[13px]"
            >
              <option value="">All departments</option>
              {(report?.filters?.departments || []).map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          </div>

          {deptParam && (
            <button
              type="button"
              onClick={() => updateFilters({ department: '' })}
              className="btn-secondary h-9 px-3 text-[12.5px]"
            >
              Reset scoped filters
            </button>
          )}
        </div>
      </div>

      {/* Natural Language Reports Q&A */}
      <section className="ops-card p-5 md:p-6 border-l-4 border-l-[#074742] space-y-4">
        <div className="flex items-start gap-3">
          <span className="w-10 h-10 rounded-xl bg-gradient-to-br from-[#094D47] to-[#032623] text-white shadow-md flex items-center justify-center shrink-0 mt-0.5">
            <Sparkles className="w-4.5 h-4.5" aria-hidden="true" />
          </span>
          <div>
            <h2 className="section-title">Ask about reports</h2>
            <p className="text-[13px] text-[#56645C] mt-0.5">
              Ask questions across sent, read, failed, and attributed reply metrics for any period or department.
            </p>
          </div>
        </div>

        <form onSubmit={(e) => void handleAskSubmit(e)} className="flex flex-col sm:flex-row gap-2.5">
          <input
            type="text"
            value={qaInput}
            onChange={(e) => setQaInput(e.target.value)}
            placeholder="e.g., How many Nursing messages were read this month?"
            aria-label="Ask about reports"
            className="field flex-1 h-[44px] px-3.5 text-[14px]"
          />
          <button
            type="submit"
            disabled={qaLoading || !qaInput.trim()}
            className="btn-primary h-[44px] px-5 text-[14px] shrink-0 disabled:opacity-50"
          >
            {qaLoading ? 'Analyzing…' : 'Ask'}
          </button>
        </form>

        {!qaAnswer && (
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <span className="text-[12px] text-[#56645C]">Try:</span>
            {QUICK_REPORT_PROMPTS.map((sample) => (
              <button
                key={sample}
                type="button"
                onClick={() => void handleAskSubmit(undefined, sample)}
                className="text-[12px] px-2.5 py-1 rounded-full bg-[#F1F4F0] border border-[#DCE3DD] text-[#18251F] hover:border-[#176344] hover:text-[#176344] transition-colors"
              >
                {sample}
              </button>
            ))}
          </div>
        )}

        {qaError && (
          <div role="alert" className="text-[13px] text-[#A73535]">
            {qaError}
          </div>
        )}

        {qaAnswer && (
          <div className="border border-[#CDDDD9] rounded-xl bg-[#F7FBFA] shadow-md p-4 space-y-3">
            <div className="flex flex-wrap gap-1.5 text-[12px] text-[#445C59]">
              {qaAnswer.interpretedFilters.map((f) => (
                <span
                  key={f}
                  className="px-2.5 py-0.5 rounded-full bg-[#E2F0ED] border border-[#A6CBC4] text-[#074742] font-medium tabular-nums"
                >
                  {f}
                </span>
              ))}
              {qaAnswer.isDemoResponse && (
                <span className="px-2.5 py-0.5 rounded-full bg-white border border-[#DCE3DD]">
                  Local demo Q&amp;A
                </span>
              )}
            </div>

            <p className="text-[14px] leading-[21px] text-[#18251F] whitespace-pre-wrap">
              {qaAnswer.answer}
            </p>

            {qaAnswer.needsClarification && qaAnswer.suggestions && (
              <div className="flex flex-wrap gap-2">
                {qaAnswer.suggestions.map((sug) => (
                  <button
                    key={sug}
                    type="button"
                    onClick={() => void handleAskSubmit(undefined, sug)}
                    className="text-[12px] px-3 py-1 rounded-full bg-white border border-[#176344]/40 text-[#176344] hover:bg-[#E8F1EC]"
                  >
                    {sug}
                  </button>
                ))}
              </div>
            )}

            {qaAnswer.tablePreview && qaAnswer.tablePreview.length > 0 && (
              <div className="overflow-x-auto bg-white border border-[#DCE3DD] rounded-[8px]">
                <table className="w-full text-left border-collapse text-[13px]">
                  <thead className="bg-[#F1F4F0] text-[#56645C]">
                    <tr>
                      {Object.keys(qaAnswer.tablePreview[0]).map((col) => (
                        <th key={col} className="py-2 px-3 font-medium border-b border-[#DCE3DD]">
                          {col}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EBF0EB]">
                    {qaAnswer.tablePreview.map((row, idx) => (
                      <tr key={idx}>
                        {Object.values(row).map((val, cIdx) => (
                          <td key={cIdx} className="py-2 px-3 tabular-nums text-[#18251F]">
                            {String(val)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </section>

      {error && (
        <div
          role="alert"
          className="text-[13.5px] text-[#A73535] bg-[#FBEFEF] border border-[#EBC7C7] rounded-[10px] p-4"
        >
          {error}
        </div>
      )}

      {/* Report Summary KPIs */}
      <section className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4">
        <div className="ops-card p-5">
          <div className="text-[13px] font-medium text-[#56645C]">Total campaigns</div>
          <div className="text-[30px] leading-[36px] font-semibold text-[#18251F] tabular-nums mt-2">
            {loading && !kpis ? '—' : kpis?.totalCampaigns ?? 0}
          </div>
          <div className="text-[12px] text-[#56645C] mt-1">Launched runs</div>
        </div>
        <div className="ops-card p-5">
          <div className="text-[13px] font-medium text-[#445C59]">Messages sent</div>
          <div className="text-[30px] leading-[36px] font-semibold text-[#074742] tabular-nums mt-2">
            {loading && !kpis ? '—' : sentTotal}
          </div>
          <div className="text-[12px] text-[#526663] mt-1">Dispatched</div>
        </div>
        <div className="ops-card p-5">
          <div className="text-[13px] font-medium text-[#445C59]">Messages delivered</div>
          <div className="text-[30px] leading-[36px] font-semibold text-[#0D6B63] tabular-nums mt-2">
            {loading && !kpis ? '—' : deliveredTotal}
          </div>
          <div className="text-[12px] text-[#526663] mt-1 tabular-nums">
            {sentTotal > 0 ? `${deliveredPct}% delivered` : 'Handset receipts'}
          </div>
        </div>
        <div className="ops-card p-5">
          <div className="text-[13px] font-medium text-[#56645C]">Messages read</div>
          <div className="text-[30px] leading-[36px] font-semibold text-[#2563EB] tabular-nums mt-2">
            {loading && !kpis ? '—' : kpis?.messagesRead ?? 0}
          </div>
          <div className="text-[12px] text-[#56645C] mt-1 tabular-nums">
            {sentTotal > 0 ? `${readPct}% read rate` : 'Read receipts'}
          </div>
        </div>
        <div className="ops-card p-5">
          <div className="text-[13px] font-medium text-[#56645C]">Messages failed</div>
          <div className="text-[30px] leading-[36px] font-semibold text-[#B43838] tabular-nums mt-2">
            {loading && !kpis ? '—' : failedTotal}
          </div>
          <div className="text-[12px] text-[#B43838] mt-1">
            {failedTotal > 0 ? 'See failure reasons below' : 'No delivery failures'}
          </div>
        </div>
        <div className="ops-card p-5">
          <div className="text-[13px] font-medium text-[#56645C]">Replies received</div>
          <div className="text-[30px] leading-[36px] font-semibold text-[#6D28D9] tabular-nums mt-2">
            {loading && !kpis ? '—' : kpis?.repliesReceived ?? 0}
          </div>
          <div className="text-[12px] text-[#56645C] mt-1 tabular-nums">
            {sentTotal > 0 ? `${replyPct}% response rate` : 'Attributed replies'}
          </div>
        </div>
      </section>

      {/* Live Campaign Queue & Delivery Monitor (includes pending Meta approvals, active sending, and failure diagnostics) */}
      <section className="ops-card overflow-hidden">
        <div className="px-5 py-4 border-b border-[#DCE3DD] flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <span className="w-8 h-8 rounded-xl bg-gradient-to-br from-[#094D47] to-[#032623] text-[#5EEAD4] flex items-center justify-center shadow-sm">
              <Activity className="w-4 h-4" aria-hidden="true" />
            </span>
            <div>
              <h2 className="section-title">Live campaign &amp; approval monitor</h2>
              <p className="text-[12.5px] text-[#56645C]">
                Tracks queued campaigns awaiting Meta approval, active sends, live Sent / Delivered / Read / Failed counts, and exact failure reasons even after browser closes.
              </p>
            </div>
          </div>
        </div>

        <div className="divide-y divide-[#EBF0EB] bg-white">
          {(report?.monitorRuns || []).length === 0 ? (
            <div className="py-8 px-5 text-center text-[13.5px] text-[#56645C]">
              No active or recent campaign runs match your current filters.
            </div>
          ) : (
            (report?.monitorRuns || []).map((mr) => {
              const awaitingApproval =
                (mr.status === 'Queued' || mr.status === 'Scheduled') &&
                mr.holdReason === 'awaiting_template_approval';
              const statusText = awaitingApproval ? `${mr.status} · Pending Meta approval` : mr.status;
              return (
                <div key={mr.runId} className="p-4 md:px-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4 hover:bg-[#F7F8F5]/70 transition-colors">
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[15px] font-semibold text-[#18251F]">{mr.title}</span>
                      <span
                        className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border text-[12px] font-medium ${runStatusBadgeStyle(mr.status, mr.holdReason)}`}
                      >
                        {(mr.status === 'Sending' || awaitingApproval) && (
                          <span className="w-1.5 h-1.5 rounded-full bg-current animate-pulse" aria-hidden="true" />
                        )}
                        {statusText}
                      </span>
                      {mr.providerTemplateName && (
                        <span className="text-[11.5px] font-mono px-2 py-0.5 rounded bg-[#EEF4F2] border border-[#CDDDD9] text-[#074742]">
                          {mr.providerTemplateName}
                        </span>
                      )}
                    </div>
                    <div className="text-[12.5px] text-[#56645C] tabular-nums flex flex-wrap gap-x-3 gap-y-0.5">
                      <span>Requested: {mr.requestedSendAtIst}</span>
                      {mr.actualStartedAtIst !== '—' && <span>Started: {mr.actualStartedAtIst}</span>}
                      {mr.excludedCount > 0 && (
                        <span className="text-[#9A5B13]">Pre-send excluded: {mr.excludedCount}</span>
                      )}
                    </div>
                    {(mr.failureReasons.length > 0 || mr.actionableError) && (
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {mr.failureReasons.map((fr, idx) => (
                          <span
                            key={idx}
                            className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-lg bg-[#FDF0F0] border border-[#EBC7C7] text-[12px] text-[#A73535]"
                          >
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                            <strong className="tabular-nums">{fr.count}×</strong> {fr.reason}
                          </span>
                        ))}
                        {mr.failureReasons.length === 0 && mr.actionableError && (
                          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-lg bg-[#FDF0F0] border border-[#EBC7C7] text-[12px] text-[#A73535]">
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                            {mr.actionableError}
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-3 shrink-0">
                    <div className="grid grid-cols-5 gap-2 text-center bg-[#F7F8F5] border border-[#DCE3DD] rounded-xl px-3 py-2 text-[12px] tabular-nums">
                      <div>
                        <div className="text-[#56645C]">Total</div>
                        <div className="font-semibold text-[#18251F] text-[14px]">{mr.metrics.totalDestinations}</div>
                      </div>
                      <div>
                        <div className="text-[#56645C]">Sent</div>
                        <div className="font-semibold text-[#074742] text-[14px]">{mr.metrics.sentCount}</div>
                      </div>
                      <div>
                        <div className="text-[#56645C]">Delivered</div>
                        <div className="font-semibold text-[#0D6B63] text-[14px]">{mr.metrics.deliveredCount}</div>
                      </div>
                      <div>
                        <div className="text-[#56645C]">Read</div>
                        <div className="font-semibold text-[#2563EB] text-[14px]">{mr.metrics.readCount}</div>
                      </div>
                      <div>
                        <div className="text-[#56645C]">Failed</div>
                        <div className="font-semibold text-[#B43838] text-[14px]">{mr.metrics.failedCount}</div>
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void openRunDrilldown(mr)}
                        className="btn-secondary h-9 px-3 text-[12.5px]"
                      >
                        Outcomes &amp; reasons
                      </button>
                      <button
                        type="button"
                        disabled={reusingRunId === mr.runId}
                        onClick={() => void handleReuseTemplateForNewRecipients(mr.campaignId, mr.runId)}
                        className="btn-secondary h-9 px-3 text-[12.5px] text-[#074742] border-[#A6CBC4] hover:bg-[#E2F0ED] disabled:opacity-50"
                        title="Reuse this campaign template and pick different recipients"
                      >
                        <Users className="w-3.5 h-3.5" aria-hidden="true" />
                        {reusingRunId === mr.runId ? 'Opening…' : 'Use for other recipients'}
                      </button>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* Department Breakdown Table */}
      <section className="ops-card overflow-hidden">
        <div className="px-5 py-4 border-b border-[#DCE3DD] flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="section-title">Department breakdown</h2>
            <p className="text-[12.5px] text-[#56645C] mt-0.5">
              Aggregated metrics per targeted department snapshot.
            </p>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-[13.5px]">
            <thead className="bg-[#F1F4F0] text-[#56645C]">
              <tr>
                <th className="py-2.5 px-4 font-medium border-b border-[#DCE3DD]">Department</th>
                <th className="py-2.5 px-4 font-medium border-b border-[#DCE3DD] text-right">Campaigns</th>
                <th className="py-2.5 px-4 font-medium border-b border-[#DCE3DD] text-right">Sent</th>
                <th className="py-2.5 px-4 font-medium border-b border-[#DCE3DD] text-right">Delivered</th>
                <th className="py-2.5 px-4 font-medium border-b border-[#DCE3DD] text-right">Read</th>
                <th className="py-2.5 px-4 font-medium border-b border-[#DCE3DD] w-36">Read Rate</th>
                <th className="py-2.5 px-4 font-medium border-b border-[#DCE3DD] text-right">Failed</th>
                <th className="py-2.5 px-4 font-medium border-b border-[#DCE3DD] text-right">Replies</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#EBF0EB] bg-white">
              {(report?.departmentBreakdown || []).length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-8 text-center text-[#56645C]">
                    No department activity in this date range.
                  </td>
                </tr>
              ) : (
                (report?.departmentBreakdown || []).map((row) => {
                  const deptReadRate = row.sent > 0 ? Math.round((row.read / row.sent) * 100) : 0;
                  return (
                    <tr key={row.department} className="hover:bg-[#F7F8F5]">
                      <td className="py-3 px-4 font-medium text-[#18251F]">{row.department}</td>
                      <td className="py-3 px-4 text-right tabular-nums">{row.campaigns}</td>
                      <td className="py-3 px-4 text-right tabular-nums text-[#074742] font-medium">{row.sent}</td>
                      <td className="py-3 px-4 text-right tabular-nums text-[#0D6B63]">{row.delivered ?? 0}</td>
                      <td className="py-3 px-4 text-right tabular-nums text-[#2563EB]">{row.read}</td>
                      <td className="py-3 px-4">
                        <div className="flex items-center gap-2">
                          <div className="flex-1 h-2 rounded-full bg-[#E7F0EE] overflow-hidden shadow-inner">
                            <div
                              className="h-full rounded-full bg-gradient-to-r from-[#042E2B] via-[#074742] to-[#0D6B63]"
                              style={{ width: `${deptReadRate}%` }}
                            />
                          </div>
                          <span className="text-[12px] text-[#56645C] tabular-nums w-9 text-right">
                            {deptReadRate}%
                          </span>
                        </div>
                      </td>
                      <td className="py-3 px-4 text-right tabular-nums text-[#A73535]">{row.failed}</td>
                      <td className="py-3 px-4 text-right tabular-nums text-[#6D28D9]">{row.replies}</td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Campaign Runs Table with Drilldown */}
      <section className="ops-card overflow-hidden">
        <div className="px-5 py-4 border-b border-[#DCE3DD]">
          <h2 className="section-title">Campaign runs (period log)</h2>
          <p className="text-[12.5px] text-[#56645C] mt-0.5">
            Inspect event timestamps in this date range, per-employee delivery receipts, and failure causes.
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-[13.5px]">
            <thead className="bg-[#F1F4F0] text-[#56645C]">
              <tr>
                <th className="py-2.5 px-4 font-medium border-b border-[#DCE3DD]">Campaign</th>
                <th className="py-2.5 px-4 font-medium border-b border-[#DCE3DD]">Started (IST)</th>
                <th className="py-2.5 px-4 font-medium border-b border-[#DCE3DD]">Status</th>
                <th className="py-2.5 px-4 font-medium border-b border-[#DCE3DD] text-right">Sent</th>
                <th className="py-2.5 px-4 font-medium border-b border-[#DCE3DD] text-right">Delivered</th>
                <th className="py-2.5 px-4 font-medium border-b border-[#DCE3DD] text-right">Read</th>
                <th className="py-2.5 px-4 font-medium border-b border-[#DCE3DD] text-right">Failed</th>
                <th className="py-2.5 px-4 font-medium border-b border-[#DCE3DD] text-right">Replies</th>
                <th className="py-2.5 px-4 font-medium border-b border-[#DCE3DD]">Outcomes</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#EBF0EB] bg-white">
              {(report?.runs || []).length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-8 text-center text-[#56645C]">
                    No launched campaign runs matched your date range filters.
                  </td>
                </tr>
              ) : (
                (report?.runs || []).map((run) => (
                  <tr key={run.runId} className="hover:bg-[#F7F8F5]">
                    <td className="py-3 px-4">
                      <div className="font-medium text-[#18251F]">{run.title}</div>
                      {run.failureReasons && run.failureReasons.length > 0 && (
                        <div className="text-[11.5px] text-[#B43838] mt-0.5">
                          {run.failureReasons.map((fr) => `${fr.count}× ${fr.reason}`).join(' · ')}
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-4 tabular-nums text-[#56645C]">{run.actualStartedAtIst}</td>
                    <td className="py-3 px-4">
                      <span
                        className={`inline-flex items-center px-2.5 py-0.5 rounded-full border text-[12px] font-medium ${runStatusBadgeStyle(run.status)}`}
                      >
                        {run.status}
                      </span>
                    </td>
                    <td className="py-3 px-4 text-right tabular-nums text-[#074742] font-medium">{run.sent}</td>
                    <td className="py-3 px-4 text-right tabular-nums text-[#0D6B63]">{run.delivered ?? 0}</td>
                    <td className="py-3 px-4 text-right tabular-nums text-[#2563EB]">{run.read}</td>
                    <td className="py-3 px-4 text-right tabular-nums text-[#B43838]">{run.failed}</td>
                    <td className="py-3 px-4 text-right tabular-nums text-[#6D28D9]">{run.replies}</td>
                    <td className="py-3 px-4">
                      <button
                        type="button"
                        onClick={() => void openRunDrilldown(run)}
                        className="text-[13px] font-medium text-[#074742] hover:underline"
                      >
                        View recipients
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Run Recipient Drilldown Drawer */}
      {selectedRun && (
        <div className="fixed inset-0 z-50 flex justify-end">
          <div
            className="fixed inset-0 bg-[#18251F]/35 backdrop-blur-[1px]"
            onClick={() => setSelectedRun(null)}
            aria-hidden="true"
          />
          <aside
            role="dialog"
            aria-modal="true"
            aria-label={`Recipient outcomes for ${selectedRun.title}`}
            className="relative z-10 w-full max-w-[760px] h-full bg-white border-l border-[#D8E3E0] md:rounded-l-2xl shadow-2xl flex flex-col overflow-hidden"
          >
            <div className="px-5 py-3.5 border-b border-[#DCE3DD] flex items-center justify-between gap-3 shrink-0">
              <div className="min-w-0">
                <h2 className="text-[15.5px] font-semibold text-[#18251F] truncate">
                  {selectedRun.title} — Live recipient outcomes
                </h2>
                <div className="text-[12px] text-[#56645C] flex flex-wrap items-center gap-2 mt-0.5">
                  <span className={`px-2 py-0.5 rounded-full border font-medium ${runStatusBadgeStyle(selectedRun.status, selectedRun.holdReason)}`}>
                    {selectedRun.holdReason === 'awaiting_template_approval' ? `${selectedRun.status} · Pending Meta approval` : selectedRun.status}
                  </span>
                  {selectedRun.providerTemplateName && (
                    <span className="font-mono text-[#074742]">{selectedRun.providerTemplateName}</span>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedRun(null)}
                aria-label="Close recipient outcomes"
                className="w-8 h-8 rounded-[8px] flex items-center justify-center text-[#56645C] hover:bg-[#F1F4F0]"
              >
                <X className="w-[18px] h-[18px]" />
              </button>
            </div>

            <div className="px-5 py-3 border-b border-[#EBF0EB] bg-[#F7F8F5] space-y-2.5 shrink-0">
              <div className="grid grid-cols-5 gap-2 text-center text-[12px] tabular-nums">
                <div className="rounded-lg bg-white border border-[#DCE3DD] py-1.5">
                  <div className="text-[#56645C]">Total</div>
                  <div className="font-semibold text-[#18251F]">{selectedRun.metrics.totalDestinations}</div>
                </div>
                <div className="rounded-lg bg-white border border-[#DCE3DD] py-1.5">
                  <div className="text-[#56645C]">Sent</div>
                  <div className="font-semibold text-[#074742]">{selectedRun.metrics.sentCount}</div>
                </div>
                <div className="rounded-lg bg-white border border-[#DCE3DD] py-1.5">
                  <div className="text-[#56645C]">Delivered</div>
                  <div className="font-semibold text-[#0D6B63]">{selectedRun.metrics.deliveredCount}</div>
                </div>
                <div className="rounded-lg bg-white border border-[#DCE3DD] py-1.5">
                  <div className="text-[#56645C]">Read</div>
                  <div className="font-semibold text-[#2563EB]">{selectedRun.metrics.readCount}</div>
                </div>
                <div className="rounded-lg bg-white border border-[#DCE3DD] py-1.5">
                  <div className="text-[#56645C]">Failed</div>
                  <div className="font-semibold text-[#B43838]">{selectedRun.metrics.failedCount}</div>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap gap-1.5">
                  {[
                    { key: 'all', label: `All (${drilldownRecipients.length})` },
                    { key: 'failed', label: `Failed (${drilldownRecipients.filter((r) => r.status === 'failed').length})` },
                    { key: 'delivered', label: `Delivered (${drilldownRecipients.filter((r) => r.status === 'delivered').length})` },
                    { key: 'read', label: `Read (${drilldownRecipients.filter((r) => r.status === 'read').length})` },
                    { key: 'sent', label: `Sent (${drilldownRecipients.filter((r) => r.status === 'sent').length})` },
                    { key: 'pending', label: `Pending (${drilldownRecipients.filter((r) => ['pending', 'dispatching', 'reconciling'].includes(r.status)).length})` },
                  ].map((tab) => (
                    <button
                      key={tab.key}
                      type="button"
                      onClick={() => setDrilldownFilter(tab.key)}
                      className={`h-7 px-2.5 rounded-full text-[12px] font-medium border transition-colors ${
                        drilldownFilter === tab.key
                          ? 'bg-[#074742] text-white border-[#074742]'
                          : 'bg-white text-[#445C59] border-[#DCE3DD] hover:bg-[#EEF4F2]'
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  disabled={reusingRunId === selectedRun.runId}
                  onClick={() => void handleReuseTemplateForNewRecipients(selectedRun.campaignId, selectedRun.runId)}
                  className="btn-secondary h-7 px-2.5 text-[12px] text-[#074742] border-[#A6CBC4]"
                >
                  Use for other recipients
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-auto p-5 space-y-5">
              {drilldownFailureBreakdown.length > 0 && (
                <div className="rounded-xl border border-[#EBC7C7] bg-[#FDF0F0] p-3.5 space-y-1.5">
                  <div className="text-[12.5px] font-semibold text-[#A73535] flex items-center gap-1.5">
                    <AlertTriangle className="w-4 h-4" aria-hidden="true" />
                    Failure reasons breakdown
                  </div>
                  <ul className="text-[12.5px] text-[#7D2626] space-y-1">
                    {drilldownFailureBreakdown.map((fb, idx) => (
                      <li key={idx} className="tabular-nums">
                        <strong>{fb.count} recipient(s):</strong> {fb.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {drilldownLoading ? (
                <p className="text-[14px] text-[#56645C]">Loading recipient outcomes…</p>
              ) : (
                <table className="w-full text-left border-collapse text-[13px]">
                  <thead className="bg-[#F1F4F0] text-[#56645C]">
                    <tr>
                      <th className="py-2.5 px-3 font-medium border-b border-[#DCE3DD]">No.</th>
                      <th className="py-2.5 px-3 font-medium border-b border-[#DCE3DD]">Employee</th>
                      <th className="py-2.5 px-3 font-medium border-b border-[#DCE3DD]">Department</th>
                      <th className="py-2.5 px-3 font-medium border-b border-[#DCE3DD]">Status</th>
                      <th className="py-2.5 px-3 font-medium border-b border-[#DCE3DD]">Milestones / Failure Reason / Reply</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EBF0EB]">
                    {drilldownRecipients
                      .filter((r) => {
                        if (drilldownFilter === 'all') return true;
                        if (drilldownFilter === 'pending') return ['pending', 'dispatching', 'reconciling'].includes(r.status);
                        return r.status === drilldownFilter;
                      })
                      .map((r) => (
                        <tr key={r.recipientRecordId}>
                          <td className="py-2.5 px-3 tabular-nums text-[#56645C]">#{r.selectionNumber}</td>
                          <td className="py-2.5 px-3">
                            <div className="font-medium text-[#18251F]">{r.employeeName}</div>
                            <div className="text-[12px] text-[#56645C] tabular-nums">{r.employeeId} · {r.maskedPhone}</div>
                          </td>
                          <td className="py-2.5 px-3 text-[#18251F]">{r.department}</td>
                          <td className="py-2.5 px-3">
                            <span
                              className={`inline-flex px-2 py-0.5 rounded-full text-[11.5px] font-semibold border ${
                                r.status === 'failed'
                                  ? 'bg-[#FDF0F0] text-[#A73535] border-[#EBC7C7]'
                                  : r.status === 'read'
                                    ? 'bg-[#EFF6FF] text-[#2563EB] border-[#BFDBFE]'
                                    : r.status === 'delivered'
                                      ? 'bg-[#E2F0ED] text-[#0D6B63] border-[#A6CBC4]'
                                      : r.status === 'sent'
                                        ? 'bg-[#EEF4F2] text-[#074742] border-[#CDDDD9]'
                                        : 'bg-[#F1F4F0] text-[#56645C] border-[#DCE3DD]'
                              }`}
                            >
                              {r.status}
                            </span>
                          </td>
                          <td className="py-2.5 px-3 text-[12px] text-[#56645C] space-y-1 tabular-nums">
                            {r.sentAtIst !== '—' && <div>Sent: {r.sentAtIst}</div>}
                            {r.deliveredAtIst !== '—' && <div className="text-[#0D6B63]">Delivered: {r.deliveredAtIst}</div>}
                            {r.readAtIst !== '—' && <div className="text-[#2563EB]">Read: {r.readAtIst}</div>}
                            {r.status === 'failed' && (
                              <div className="text-[#A73535] font-medium">
                                {r.failedAtIst !== '—' ? `Failed (${r.failedAtIst}): ` : 'Failed: '}
                                {r.lastError || 'WhatsApp delivery failed'}
                                {r.lastErrorCode && (
                                  <span className="ml-1.5 text-[11px] font-mono px-1.5 py-0.5 rounded bg-[#FDF0F0] border border-[#EBC7C7]">
                                    {r.lastErrorCode}
                                  </span>
                                )}
                              </div>
                            )}
                            {r.replyText && (
                              <div className="text-[#18251F] pt-0.5 font-medium">
                                Reply ({r.repliedAtIst}): “{r.replyText}”
                              </div>
                            )}
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              )}

              {drilldownExclusions.length > 0 && (
                <div className="border-t border-[#DCE3DD] pt-4 space-y-2">
                  <h3 className="text-[13px] font-semibold text-[#18251F]">
                    Excluded before dispatch ({drilldownExclusions.length})
                  </h3>
                  <div className="rounded-xl border border-[#DCE3DD] divide-y divide-[#EBF0EB] text-[12.5px]">
                    {drilldownExclusions.map((ex, i) => (
                      <div key={i} className="px-3.5 py-2 flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium text-[#18251F]">
                          #{ex.selectionNumber} {ex.name} ({ex.department})
                        </span>
                        <span className="px-2 py-0.5 rounded-full bg-[#FEF7EC] border border-[#E9CA92] text-[#9A5B13]">
                          {exclusionLabel(ex.reason)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}
