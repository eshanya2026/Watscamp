import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  BarChart3,
  CalendarClock,
  CheckCircle2,
  Clock,
  Pause,
  Play,
  Radio,
  RefreshCw,
  Send,
  Users,
  X,
} from 'lucide-react';
import { apiFetch } from '../api/client';
import { LiveMonitorRunRow } from '../types';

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
  lastError?: string;
  replyText?: string;
}

function formatCountdown(targetIso?: string, nowMs: number = Date.now()): string {
  if (!targetIso) return '';
  const target = new Date(targetIso).getTime();
  if (Number.isNaN(target)) return '';
  const diffSec = Math.round((target - nowMs) / 1000);
  if (diffSec <= 0) return 'Starting now…';
  const days = Math.floor(diffSec / 86400);
  const hrs = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  const secs = diffSec % 60;
  if (days > 0) return `Starts in ${days}d ${hrs}h`;
  if (hrs > 0) return `Starts in ${hrs}h ${mins}m`;
  if (mins > 0) return `Starts in ${mins}m ${secs}s`;
  return `Starts in ${secs}s`;
}

function statusPillClass(status: string, holdReason?: string): string {
  if (status === 'Completed') return 'bg-[#E2F0ED] text-[#074742] border-[#A6CBC4]';
  if (status === 'Needs attention') return 'bg-[#FDF0F0] text-[#B43838] border-[#EBC7C7]';
  if (status === 'Partially failed') return 'bg-[#FEF7EC] text-[#9A5B13] border-[#F3D9B1]';
  if (status === 'Queued' && holdReason === 'awaiting_template_approval') {
    return 'bg-[#FEF7EC] text-[#9A5B13] border-[#E9CA92]';
  }
  if (status === 'Scheduled') return 'bg-[#F3F0FF] text-[#5B21B6] border-[#DDD6FE]';
  if (status === 'Sending' || status === 'Queued') return 'bg-[#EFF6FF] text-[#1D4ED8] border-[#BFDBFE]';
  return 'bg-[#E7F0EE] text-[#445C59] border-[#CDDDD9]';
}

export function LiveMonitorPage() {
  const navigate = useNavigate();
  const [runs, setRuns] = useState<LiveMonitorRunRow[]>([]);
  const [localDate, setLocalDate] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [livePolling, setLivePolling] = useState(true);
  const [lastSyncedAt, setLastSyncedAt] = useState('');
  const [nowTickMs, setNowTickMs] = useState(() => Date.now());

  // Live recipient drilldown modal state
  const [inspectRun, setInspectRun] = useState<LiveMonitorRunRow | null>(null);
  const [recipients, setRecipients] = useState<RunRecipientOutcome[]>([]);
  const [inspectLoading, setInspectLoading] = useState(false);

  const fetchLiveRuns = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true);
      setError('');
    }
    try {
      const res = await apiFetch<{
        success: boolean;
        localDate: string;
        runs: LiveMonitorRunRow[];
      }>('/live-monitor');
      setRuns(res.runs || []);
      setLocalDate(res.localDate || '');
      setLastSyncedAt(
        new Date().toLocaleTimeString('en-IN', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          timeZone: 'Asia/Kolkata',
        })
      );
    } catch (err) {
      if (!silent) setError(err instanceof Error ? err.message : 'Unable to load live campaigns.');
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchLiveRuns(false);
  }, [fetchLiveRuns]);

  // Fast 3-second live polling
  useEffect(() => {
    if (!livePolling) return;
    const id = window.setInterval(() => {
      void fetchLiveRuns(true);
    }, 3000);
    return () => window.clearInterval(id);
  }, [livePolling, fetchLiveRuns]);

  // 1-second tick for scheduled countdowns
  useEffect(() => {
    const id = window.setInterval(() => setNowTickMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const loadRecipients = useCallback(async (runId: string, silent = false) => {
    if (!silent) setInspectLoading(true);
    try {
      const res = await apiFetch<{ recipients: RunRecipientOutcome[] }>(`/reports/runs/${runId}`);
      setRecipients(res.recipients || []);
    } catch {
      // Keep previous list on transient poll failure
    } finally {
      if (!silent) setInspectLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!inspectRun || !livePolling) return;
    const id = window.setInterval(() => {
      void loadRecipients(inspectRun.runId, true);
    }, 3000);
    return () => window.clearInterval(id);
  }, [inspectRun, livePolling, loadRecipients]);

  const counts = useMemo(() => {
    let active = 0;
    let scheduled = 0;
    let completedToday = 0;
    for (const r of runs) {
      if (r.status === 'Scheduled') scheduled += 1;
      else if (r.status === 'Completed' || r.status === 'Partially failed') completedToday += 1;
      else active += 1;
    }
    return { active, scheduled, completedToday };
  }, [runs]);

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex items-start gap-3.5">
          <div className="relative w-11 h-11 rounded-2xl bg-gradient-to-br from-[#094D47] via-[#063834] to-[#02211F] text-[#5EEAD4] shadow-md flex items-center justify-center shrink-0">
            {livePolling && (
              <span
                className="absolute inset-0 rounded-2xl border-2 border-[#0D6B63] live-radar-ring pointer-events-none"
                aria-hidden="true"
              />
            )}
            <Radio className="w-5 h-5" aria-hidden="true" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="page-title">Live Monitor</h1>
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-[#E2F0ED] border border-[#9ECAC1] text-[#074742] text-[11.5px] font-semibold tracking-wide">
                <span className="relative flex h-2 w-2">
                  {livePolling && (
                    <span className="live-radar-ring absolute inline-flex h-full w-full rounded-full bg-[#0D6B63]" />
                  )}
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-[#074742]" />
                </span>
                {livePolling ? 'LIVE · 3s' : 'PAUSED'}
              </span>
            </div>
            <p className="text-[14px] text-[#56645C] mt-1">
              Real-time tracking for active, scheduled, and today&apos;s completed campaigns ({localDate || 'Asia/Kolkata'}). Past campaigns move to Reports automatically the next day.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {lastSyncedAt && (
            <span className="text-[12.5px] text-[#445C59] bg-white border border-[#D8E3E0] rounded-full px-3 py-1.5 tabular-nums shadow-xs">
              Synced {lastSyncedAt} IST
            </span>
          )}
          <button
            type="button"
            onClick={() => setLivePolling((v) => !v)}
            className="btn-secondary h-9 px-3.5 text-[13px]"
          >
            {livePolling ? <Pause className="w-3.5 h-3.5" aria-hidden="true" /> : <Play className="w-3.5 h-3.5" aria-hidden="true" />}
            {livePolling ? 'Pause live' : 'Resume live'}
          </button>
          <button
            type="button"
            onClick={() => void fetchLiveRuns(false)}
            className="btn-secondary h-9 px-3.5 text-[13px]"
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            Refresh
          </button>
        </div>
      </header>

      {/* Summary Strip */}
      <section className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="ops-card p-4 flex items-center justify-between">
          <div>
            <div className="text-[12.5px] font-medium text-[#56645C]">Sending / Pending Meta</div>
            <div className="text-[26px] font-semibold text-[#1D4ED8] tabular-nums mt-0.5">{counts.active}</div>
          </div>
          <span className="w-10 h-10 rounded-xl bg-[#EFF6FF] border border-[#BFDBFE] text-[#1D4ED8] flex items-center justify-center">
            <Send className="w-4.5 h-4.5" aria-hidden="true" />
          </span>
        </div>
        <div className="ops-card p-4 flex items-center justify-between">
          <div>
            <div className="text-[12.5px] font-medium text-[#56645C]">Scheduled Upcoming</div>
            <div className="text-[26px] font-semibold text-[#5B21B6] tabular-nums mt-0.5">{counts.scheduled}</div>
          </div>
          <span className="w-10 h-10 rounded-xl bg-[#F3F0FF] border border-[#DDD6FE] text-[#5B21B6] flex items-center justify-center">
            <CalendarClock className="w-4.5 h-4.5" aria-hidden="true" />
          </span>
        </div>
        <div className="ops-card p-4 flex items-center justify-between">
          <div>
            <div className="text-[12.5px] font-medium text-[#56645C]">Completed Today</div>
            <div className="text-[26px] font-semibold text-[#074742] tabular-nums mt-0.5">{counts.completedToday}</div>
          </div>
          <span className="w-10 h-10 rounded-xl bg-[#E2F0ED] border border-[#A6CBC4] text-[#074742] flex items-center justify-center">
            <CheckCircle2 className="w-4.5 h-4.5" aria-hidden="true" />
          </span>
        </div>
      </section>

      {error && (
        <div role="alert" className="text-[13.5px] text-[#A73535] bg-[#FBEFEF] border border-[#EBC7C7] rounded-[10px] p-4">
          {error}
        </div>
      )}

      {loading && runs.length === 0 ? (
        <div className="ops-card p-10 text-center text-[14px] text-[#56645C]">
          Loading live campaign feed…
        </div>
      ) : runs.length === 0 ? (
        <section className="ops-card p-10 md:p-14 text-center space-y-4 anim-rise">
          <div className="w-14 h-14 mx-auto rounded-2xl bg-[#E2F0ED] border border-[#CDDDD9] text-[#074742] flex items-center justify-center">
            <Activity className="w-6 h-6" aria-hidden="true" />
          </div>
          <div className="space-y-1.5 max-w-[460px] mx-auto">
            <h2 className="section-title">No active or scheduled campaigns right now</h2>
            <p className="text-[13.5px] text-[#56645C]">
              Any campaign you send or schedule today will appear here with real-time delivery counts, and move automatically to Reports tomorrow.
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
            <button
              type="button"
              onClick={() => navigate('/campaigns/new')}
              className="btn-primary h-10 px-5 text-[13.5px]"
            >
              Create campaign
              <ArrowRight className="w-4 h-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => navigate('/reports')}
              className="btn-secondary h-10 px-4 text-[13.5px]"
            >
              <BarChart3 className="w-4 h-4" aria-hidden="true" />
              View past reports
            </button>
          </div>
        </section>
      ) : (
        <section className="space-y-4">
          {runs.map((mr, idx) => {
            const awaitingApproval =
              (mr.status === 'Queued' || mr.status === 'Scheduled') &&
              mr.holdReason === 'awaiting_template_approval';
            const isActiveStream = mr.status === 'Sending' || mr.status === 'Queued';
            const isScheduled = mr.status === 'Scheduled';
            const total = Math.max(0, mr.metrics.totalDestinations);
            const processed = Math.min(total, mr.metrics.sentCount + mr.metrics.failedCount);
            const pct = total > 0 ? Math.round((processed / total) * 100) : 0;
            const countdown = isScheduled ? formatCountdown(mr.requestedSendAt, nowTickMs) : '';

            return (
              <article
                key={mr.runId}
                style={{ animationDelay: `${Math.min(idx * 50, 250)}ms` }}
                className={`ops-card p-5 md:p-6 space-y-4 anim-rise transition-all ${
                  isActiveStream ? 'live-card-active border-[#7DB8B0]' : ''
                }`}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <h2 className="text-[17px] font-semibold text-[#0F2321]">{mr.title}</h2>
                      <span
                        className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border text-[12px] font-semibold ${statusPillClass(
                          mr.status,
                          mr.holdReason
                        )}`}
                      >
                        {(mr.status === 'Sending' || awaitingApproval) && (
                          <span className="relative flex h-2 w-2">
                            <span className="live-radar-ring absolute inline-flex h-full w-full rounded-full bg-current" />
                            <span className="relative inline-flex rounded-full h-2 w-2 bg-current" />
                          </span>
                        )}
                        {awaitingApproval ? `${mr.status} · Pending Meta approval` : mr.status}
                      </span>
                      {countdown && (
                        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-[#F3F0FF] border border-[#DDD6FE] text-[#5B21B6] text-[12px] font-medium tabular-nums">
                          <Clock className="w-3 h-3" aria-hidden="true" />
                          {countdown}
                        </span>
                      )}
                      {mr.providerTemplateName && (
                        <span className="text-[11.5px] font-mono px-2 py-0.5 rounded bg-[#EEF4F2] border border-[#CDDDD9] text-[#074742]">
                          {mr.providerTemplateName}
                        </span>
                      )}
                    </div>
                    <div className="text-[12.5px] text-[#56645C] flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span>Scheduled / Requested: {mr.requestedSendAtIst}</span>
                      {mr.actualStartedAtIst !== '—' && <span>Started: {mr.actualStartedAtIst}</span>}
                      {mr.completedAtIst !== '—' && <span>Completed: {mr.completedAtIst}</span>}
                      {mr.departments.length > 0 && <span>Depts: {mr.departments.join(', ')}</span>}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => {
                        setInspectRun(mr);
                        void loadRecipients(mr.runId, false);
                      }}
                      className="btn-secondary h-9 px-3.5 text-[12.5px]"
                    >
                      <Users className="w-3.5 h-3.5" aria-hidden="true" />
                      Live recipients
                    </button>
                    <button
                      type="button"
                      onClick={() => navigate(`/reports?campaignId=${encodeURIComponent(mr.campaignId)}`)}
                      className="btn-secondary h-9 px-3.5 text-[12.5px]"
                    >
                      <BarChart3 className="w-3.5 h-3.5" aria-hidden="true" />
                      Report
                    </button>
                  </div>
                </div>

                {/* Animated Progress Bar */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[12px] text-[#445C59] tabular-nums">
                    <span>
                      {isScheduled
                        ? 'Waiting for scheduled dispatch window'
                        : awaitingApproval
                          ? 'Submitted to Meta — waiting for approval confirmation'
                          : `Dispatch progress (${processed} of ${total} processed)`}
                    </span>
                    <span className="font-semibold text-[#074742]">{pct}%</span>
                  </div>
                  <div className="h-2.5 w-full rounded-full bg-[#E7F0EE] overflow-hidden border border-[#D8E3E0]">
                    <div
                      style={{ width: `${Math.max(isActiveStream ? 8 : 0, pct)}%` }}
                      className={`relative h-full rounded-full transition-all duration-500 overflow-hidden ${
                        mr.status === 'Needs attention'
                          ? 'bg-[#B43838]'
                          : isScheduled
                            ? 'bg-[#6D28D9]'
                            : 'bg-gradient-to-r from-[#094D47] via-[#0D6B63] to-[#14B8A6]'
                      } ${isActiveStream ? 'live-progress-shimmer' : ''}`}
                    />
                  </div>
                </div>

                {/* Animated Live KPI Counters */}
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
                  {[
                    { label: 'Destinations', val: mr.metrics.totalDestinations, tone: 'text-[#0F2321]' },
                    { label: 'Sent', val: mr.metrics.sentCount, tone: 'text-[#074742]' },
                    { label: 'Delivered', val: mr.metrics.deliveredCount, tone: 'text-[#0D6B63]' },
                    { label: 'Read', val: mr.metrics.readCount, tone: 'text-[#2563EB]' },
                    { label: 'Failed', val: mr.metrics.failedCount, tone: 'text-[#B43838]' },
                    { label: 'Replies', val: mr.metrics.replyCount, tone: 'text-[#6D28D9]' },
                  ].map((m) => (
                    <div key={m.label} className="rounded-xl border border-[#DCE3DD] bg-white px-3 py-2.5 text-center shadow-xs">
                      <div className="text-[11px] font-medium text-[#56645C]">{m.label}</div>
                      <div key={`${m.label}-${m.val}`} className={`text-[19px] font-semibold tabular-nums mt-0.5 anim-metric-pop ${m.tone}`}>
                        {m.val}
                      </div>
                    </div>
                  ))}
                </div>

                {/* Failure & Error Diagnostics */}
                {(mr.failureReasons.length > 0 || mr.actionableError || mr.providerDiagnostics) && (
                  <div className="rounded-xl border border-[#EBC7C7] bg-[#FDF0F0]/80 px-3.5 py-2.5 flex flex-wrap items-center gap-2 text-[12.5px] text-[#7D2626]">
                    <AlertTriangle className="w-4 h-4 shrink-0 text-[#B43838]" aria-hidden="true" />
                    <span className="font-semibold">Failure reason:</span>
                    {mr.failureReasons.map((fr) => (
                      <span
                        key={`${fr.category}-${fr.reason}`}
                        className="px-2 py-0.5 rounded-full bg-white border border-[#EBC7C7] text-[#B43838] font-medium"
                      >
                        {fr.reason} ({fr.count})
                      </span>
                    ))}
                    {mr.failureReasons.length === 0 && (
                      <span>{mr.providerDiagnostics || mr.actionableError}</span>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </section>
      )}

      {/* Live Recipient Drilldown Modal */}
      {inspectRun && (
        <div
          className="fixed inset-0 z-50 bg-[#062926]/50 backdrop-blur-[2px] flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label={`Live recipients for ${inspectRun.title}`}
        >
          <div className="bg-white rounded-2xl border border-[#CDDDD9] shadow-2xl w-full max-w-[780px] max-h-[82vh] flex flex-col overflow-hidden anim-rise">
            <div className="px-5 py-4 border-b border-[#DCE3DD] flex items-center justify-between gap-3">
              <div>
                <h2 className="section-title">{inspectRun.title} — Live Recipients</h2>
                <p className="text-[12.5px] text-[#56645C]">
                  Updates automatically every 3 seconds ({inspectRun.runId})
                </p>
              </div>
              <button
                type="button"
                onClick={() => setInspectRun(null)}
                aria-label="Close live recipients modal"
                className="w-8 h-8 rounded-xl flex items-center justify-center text-[#56645C] hover:bg-[#EEF4F2]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-4">
              {inspectLoading && recipients.length === 0 ? (
                <div className="py-10 text-center text-[13.5px] text-[#56645C]">Loading recipient delivery status…</div>
              ) : recipients.length === 0 ? (
                <div className="py-10 text-center text-[13.5px] text-[#56645C]">No recipient records found yet.</div>
              ) : (
                <table className="w-full text-left border-collapse text-[13px]">
                  <thead>
                    <tr className="border-b border-[#DCE3DD] text-[11.5px] uppercase text-[#56645C]">
                      <th className="py-2 px-2.5">#</th>
                      <th className="py-2 px-2.5">Staff</th>
                      <th className="py-2 px-2.5">Department</th>
                      <th className="py-2 px-2.5">Phone</th>
                      <th className="py-2 px-2.5">Status</th>
                      <th className="py-2 px-2.5">Details</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EEF2EE]">
                    {recipients.map((rec) => (
                      <tr key={rec.recipientRecordId}>
                        <td className="py-2 px-2.5 tabular-nums text-[#56645C]">{rec.selectionNumber}</td>
                        <td className="py-2 px-2.5 font-medium text-[#0F2321]">{rec.employeeName}</td>
                        <td className="py-2 px-2.5 text-[#445C59]">{rec.department}</td>
                        <td className="py-2 px-2.5 font-mono text-[12px] text-[#445C59]">{rec.maskedPhone}</td>
                        <td className="py-2 px-2.5">
                          <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-[#EEF4F2] text-[#074742] capitalize">
                            {rec.status}
                          </span>
                        </td>
                        <td className="py-2 px-2.5 text-[12px] text-[#B43838]">
                          {rec.lastError || rec.replyText || (rec.readAtIst !== '—' ? `Read ${rec.readAtIst}` : rec.deliveredAtIst !== '—' ? `Delivered ${rec.deliveredAtIst}` : rec.sentAtIst !== '—' ? `Sent ${rec.sentAtIst}` : 'Pending')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

