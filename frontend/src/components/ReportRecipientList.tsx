import { forwardRef, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCheck, Download, Eye, Info, Reply, RotateCw, Search, Send, Users, X } from 'lucide-react';
import { apiFetch } from '../api/client';
import { AnimatedCount } from './AnimatedCount';

export type RecipientListMetric = 'all' | 'sent' | 'delivered' | 'read' | 'unread' | 'failed' | 'replies';

interface RecipientRow {
  id: string;
  employeeId: string;
  employeeName: string;
  department: string;
  designation: string;
  maskedPhone: string;
  campaign: string;
  runId: string;
  status: string;
  eventAtIst: string;
  sentAtIst: string;
  deliveredAtIst: string;
  readAtIst: string;
  failedAtIst: string;
  repliedAtIst: string;
  failureReason?: string;
  errorCode?: string;
  replyText?: string;
  resendCount?: number;
  lastResentAtIst?: string;
  lastResentBy?: string;
}

const TABS: { metric: RecipientListMetric; label: string; when: string; dot: string }[] = [
  { metric: 'all', label: 'All', when: 'Last update', dot: 'bg-[#445C59]' },
  { metric: 'sent', label: 'Sent', when: 'Sent at', dot: 'bg-[#074742]' },
  { metric: 'delivered', label: 'Delivered', when: 'Delivered at', dot: 'bg-[#0D9488]' },
  { metric: 'read', label: 'Read', when: 'Read at', dot: 'bg-[#2563EB]' },
  { metric: 'unread', label: 'Not read yet', when: 'Delivered at', dot: 'bg-[#D97706]' },
  { metric: 'failed', label: 'Failed', when: 'Failed at', dot: 'bg-[#B43838]' },
  { metric: 'replies', label: 'Replied', when: 'Replied at', dot: 'bg-[#6D28D9]' },
];

const STATUS: Record<string, { label: string; style: string }> = {
  pending: { label: 'Queued', style: 'bg-[#F1F5F3] text-[#56645C] border-[#DCE3DD]' },
  dispatching: { label: 'Sending', style: 'bg-[#F1F5F3] text-[#56645C] border-[#DCE3DD]' },
  reconciling: { label: 'Sending', style: 'bg-[#F1F5F3] text-[#56645C] border-[#DCE3DD]' },
  sent: { label: 'Sent', style: 'bg-[#E7F0EE] text-[#074742] border-[#CDDDD9]' },
  delivered: { label: 'Delivered', style: 'bg-[#E2F5F2] text-[#0F766E] border-[#A7DDD5]' },
  read: { label: 'Read', style: 'bg-[#EFF6FF] text-[#1D4ED8] border-[#BFDBFE]' },
  failed: { label: 'Failed', style: 'bg-[#FDF0F0] text-[#B43838] border-[#EBC7C7]' },
  replied: { label: 'Replied', style: 'bg-[#F5F0FF] text-[#6D28D9] border-[#DDD0F7]' },
};

const when = (value: string) => (value && value !== '—' ? value : '');
const csvCell = (value: string) => (/[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);

/** The four delivery steps as a compact progress track for one recipient. */
function StepTrack({ row }: { row: RecipientRow }) {
  if (row.status === 'failed') {
    return <span className="text-[12px] font-medium text-[#B43838]">Failed {when(row.failedAtIst)}</span>;
  }
  const steps = [
    { label: 'Sent', at: when(row.sentAtIst), color: 'bg-[#074742]' },
    { label: 'Delivered', at: when(row.deliveredAtIst), color: 'bg-[#0D9488]' },
    { label: 'Read', at: when(row.readAtIst), color: 'bg-[#2563EB]' },
    { label: 'Replied', at: when(row.repliedAtIst), color: 'bg-[#6D28D9]' },
  ];
  return (
    <div className="flex items-center gap-1" aria-label={steps.filter(s => s.at).map(s => `${s.label} ${s.at}`).join(', ') || 'Not sent yet'}>
      {steps.map((step, i) => (
        <span key={step.label} className="flex items-center gap-1" title={step.at ? `${step.label}: ${step.at}` : `${step.label}: not yet`}>
          {i > 0 && <span className={`h-0.5 w-4 rounded ${step.at ? step.color : 'bg-[#DCE3DD]'}`} />}
          <span className={`h-2.5 w-2.5 rounded-full ${step.at ? step.color : 'border border-[#C9D5D0] bg-white'}`} />
        </span>
      ))}
    </div>
  );
}

/** Full delivery history for one recipient, with "Send again" when the message failed. */
function RecipientDetails({ row, onClose, onResend, resending }: {
  row: RecipientRow;
  onClose: () => void;
  onResend: (row: RecipientRow) => void;
  resending: boolean;
}) {
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => { closeButton.current?.focus(); }, []);
  const status = STATUS[row.status] || { label: row.status, style: STATUS.sent.style };
  const failed = row.status === 'failed';
  const steps = [
    { label: 'Sent', at: when(row.sentAtIst), icon: Send, color: '#074742' },
    { label: 'Delivered', at: when(row.deliveredAtIst), icon: CheckCheck, color: '#0D9488' },
    { label: 'Read', at: when(row.readAtIst), icon: Eye, color: '#2563EB' },
    { label: 'Replied', at: when(row.repliedAtIst), icon: Reply, color: '#6D28D9' },
    ...(failed || when(row.failedAtIst) ? [{ label: 'Failed', at: when(row.failedAtIst), icon: AlertTriangle, color: '#B43838' }] : []),
  ];
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0B1F1C]/40 p-4" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-labelledby="recipient-details-title" onClick={e => e.stopPropagation()}
        onKeyDown={e => { if (e.key === 'Escape') onClose(); }}
        className="anim-rise max-h-[calc(100dvh-2rem)] w-full max-w-md overflow-y-auto rounded-2xl border border-[#CDDDD9] bg-white shadow-2xl">
        <div className="flex items-start gap-3 border-b border-[#DCE7E2] px-5 py-4">
          <div className="min-w-0 flex-1">
            <h3 id="recipient-details-title" className="text-[16px] font-semibold text-[#18251F]">{row.employeeName}</h3>
            <p className="text-[12px] text-[#6B7A73]">{[row.employeeId, row.designation, row.department].filter(Boolean).join(' · ')}</p>
            <p className="text-[12px] text-[#6B7A73]">{[row.maskedPhone, row.campaign].filter(Boolean).join(' · ')}</p>
          </div>
          <span className={`mt-0.5 rounded-full border px-2 py-0.5 text-[11.5px] font-medium ${status.style}`}>{status.label}</span>
          <button ref={closeButton} type="button" onClick={onClose} aria-label="Close details"
            className="grid h-8 w-8 place-items-center rounded-full text-[#445C59] hover:bg-[#E8F1EE]"><X className="h-4 w-4" /></button>
        </div>

        <ol className="space-y-0 px-5 py-4">
          {steps.map(({ label, at, icon: Icon, color }, i) => (
            <li key={label} className="relative flex gap-3 pb-4 last:pb-0">
              {i < steps.length - 1 && <span className="absolute left-[13px] top-7 h-[calc(100%-1.5rem)] w-px bg-[#DCE7E2]" aria-hidden="true" />}
              <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full border"
                style={at ? { background: `${color}14`, borderColor: `${color}55`, color } : { borderColor: '#DCE3DD', color: '#A3B0AA' }}>
                <Icon className="h-3.5 w-3.5" aria-hidden="true" />
              </span>
              <div className="pt-0.5">
                <div className={`text-[13px] font-medium ${at ? 'text-[#18251F]' : 'text-[#8A968F]'}`}>{label}</div>
                <div className="text-[12px] tabular-nums text-[#56645C]">{at || 'Not yet'}</div>
              </div>
            </li>
          ))}
        </ol>

        {failed && (
          <div className="mx-5 mb-4 rounded-xl border border-[#EBC7C7] bg-[#FDF0F0] p-3.5">
            <div className="text-[12px] font-semibold uppercase tracking-wide text-[#B43838]">Why it failed</div>
            <p className="mt-1 text-[13px] text-[#7F2626]">{row.failureReason || 'WhatsApp delivery failed'}</p>
            {row.errorCode && <p className="mt-1 font-mono text-[11px] text-[#9A4545]">Code: {row.errorCode}</p>}
            <button type="button" onClick={() => onResend(row)} disabled={resending}
              className="btn-primary mt-3 h-9 gap-1.5 px-4 text-[13px] disabled:opacity-50">
              <RotateCw className={`h-3.5 w-3.5 ${resending ? 'animate-spin' : ''}`} aria-hidden="true" />
              {resending ? 'Sending again…' : 'Send again'}
            </button>
          </div>
        )}

        {row.replyText && (
          <div className="mx-5 mb-4 rounded-xl border border-[#DDD0F7] bg-[#F5F0FF] p-3.5">
            <div className="text-[12px] font-semibold uppercase tracking-wide text-[#6D28D9]">Reply</div>
            <p className="mt-1 whitespace-pre-line text-[13px] text-[#18251F]">{row.replyText}</p>
          </div>
        )}

        {!!row.resendCount && (
          <p className="px-5 pb-4 text-[12px] text-[#56645C]">
            Sent again {row.resendCount} time{row.resendCount > 1 ? 's' : ''}{when(row.lastResentAtIst || '') && `, last on ${row.lastResentAtIst}`}{row.lastResentBy && ` by ${row.lastResentBy}`}.
          </p>
        )}
      </div>
    </div>
  );
}

export const ReportRecipientList = forwardRef<HTMLElement, {
  metric: RecipientListMetric;
  onMetricChange: (metric: RecipientListMetric) => void;
  /** range / from / to / department / campaignId, same as the KPI cards. */
  filterQuery: string;
  live: boolean;
}>(function ReportRecipientList({ metric, onMetricChange, filterQuery, live }, ref) {
  const [rows, setRows] = useState<RecipientRow[]>([]);
  const [counts, setCounts] = useState<Partial<Record<RecipientListMetric, number>>>({});
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [department, setDepartment] = useState('');
  const [flashing, setFlashing] = useState<Set<string>>(new Set());
  const lastStatus = useRef<Map<string, string> | null>(null);
  const [detailsId, setDetailsId] = useState<string | null>(null);
  const [resending, setResending] = useState<Set<string>>(new Set());
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const tab = TABS.find(t => t.metric === metric)!;

  const load = useCallback(async (silent: boolean) => {
    if (!silent) setLoading(true);
    try {
      const res = await apiFetch<{ rows: RecipientRow[]; counts: Record<RecipientListMetric, number>; truncated: boolean }>(
        `/reports/recipients?metric=${metric}&${filterQuery}`);
      // Flash rows that are new or whose status moved since the last live refresh.
      const previous = lastStatus.current;
      if (silent && previous) {
        const changed = res.rows.filter(r => previous.get(r.id) !== r.status).map(r => r.id);
        if (changed.length) setFlashing(new Set(changed));
      }
      lastStatus.current = new Map(res.rows.map(r => [r.id, r.status]));
      setRows(res.rows);
      setCounts(res.counts);
      setTruncated(res.truncated);
      setError('');
    } catch (err) {
      if (!silent) setError(err instanceof Error ? err.message : 'Unable to load recipient status.');
    } finally {
      if (!silent) setLoading(false);
    }
  }, [metric, filterQuery]);

  useEffect(() => {
    lastStatus.current = null;
    setDepartment('');
    void load(false);
  }, [load]);

  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => void load(true), 4000);
    return () => clearInterval(timer);
  }, [live, load]);

  useEffect(() => {
    if (!flashing.size) return;
    const timer = setTimeout(() => setFlashing(new Set()), 2500);
    return () => clearTimeout(timer);
  }, [flashing]);

  const departments = useMemo(() => [...new Set(rows.map(r => r.department))].sort(), [rows]);
  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter(r => (!department || r.department === department) && (!q ||
      [r.employeeName, r.employeeId, r.department, r.designation, r.campaign, r.maskedPhone, r.failureReason || '', r.replyText || '']
        .some(v => v.toLowerCase().includes(q))));
  }, [rows, search, department]);

  function exportCsv() {
    const header = ['Employee', 'Employee ID', 'Department', 'Designation', 'Phone', 'Campaign', 'Status', 'Sent', 'Delivered', 'Read', 'Failed', 'Replied', 'Failure reason', 'Reply'];
    const lines = visible.map(r => [r.employeeName, r.employeeId, r.department, r.designation, r.maskedPhone, r.campaign,
      STATUS[r.status]?.label || r.status, when(r.sentAtIst), when(r.deliveredAtIst), when(r.readAtIst), when(r.failedAtIst),
      when(r.repliedAtIst), r.failureReason || '', r.replyText || ''].map(csvCell).join(','));
    const url = URL.createObjectURL(new Blob([[header.join(','), ...lines].join('\n')], { type: 'text/csv' }));
    Object.assign(document.createElement('a'), { href: url, download: `recipient-status-${metric}.csv` }).click();
    URL.revokeObjectURL(url);
  }

  const showReply = metric === 'replies';
  const details = detailsId ? rows.find(r => r.id === detailsId) : undefined;

  async function resend(row: RecipientRow) {
    if (resending.has(row.id)) return;
    setResending(prev => new Set(prev).add(row.id));
    setNotice(null);
    try {
      await apiFetch(`/reports/recipients/${encodeURIComponent(row.id)}/resend`, { method: 'POST' });
      // Show it as queued straight away; the live refresh then tracks it through sent → delivered → read.
      setRows(prev => prev.map(r => (r.id === row.id ? { ...r, status: 'pending', failedAtIst: '', failureReason: undefined, errorCode: undefined, sentAtIst: '', deliveredAtIst: '', readAtIst: '' } : r)));
      setNotice({ kind: 'ok', text: `Sending again to ${row.employeeName}.` });
      void load(true);
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : 'Could not send again.' });
    } finally {
      setResending(prev => { const next = new Set(prev); next.delete(row.id); return next; });
    }
  }

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(timer);
  }, [notice]);
  return (
    <section ref={ref} className="ops-card overflow-hidden scroll-mt-4" aria-labelledby="recipient-status-title">
      <div className="flex flex-wrap items-center gap-3 px-5 pt-5 pb-4">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-[#E2F0ED] text-[#074742]"><Users className="h-4 w-4" aria-hidden="true" /></span>
        <div className="min-w-0 flex-1">
          <h2 id="recipient-status-title" className="text-[16px] font-semibold text-[#18251F]">Recipient status</h2>
          <p className="flex items-center gap-1.5 text-[12.5px] text-[#56645C]">
            <span className="relative flex h-2 w-2" aria-hidden="true">
              {live && <span className="live-radar-ring absolute inset-0 rounded-full bg-[#0D9488]" />}
              <span className={`relative h-2 w-2 rounded-full ${live ? 'bg-[#0D9488]' : 'bg-[#8A968F]'}`} />
            </span>
            {live ? 'Live — each person’s message status updates every 4 seconds' : 'Live updates paused'}
          </p>
        </div>
        <button type="button" onClick={exportCsv} disabled={!visible.length} className="btn-secondary h-9 gap-1.5 px-3 text-[12.5px] disabled:opacity-40">
          <Download className="h-3.5 w-3.5" aria-hidden="true" /> Export CSV
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2 border-y border-[#DCE7E2] bg-[#F6FAF8] px-5 py-3">
        <div role="tablist" aria-label="Filter by message status" className="flex flex-wrap gap-1.5">
          {TABS.map(t => {
            const active = t.metric === metric;
            return (
              <button key={t.metric} type="button" role="tab" aria-selected={active} onClick={() => onMetricChange(t.metric)}
                className={`inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-[12.5px] font-medium transition-colors ${active ? 'border-[#074742] bg-[#074742] text-white shadow-sm' : 'border-[#CDDDD9] bg-white text-[#445C59] hover:bg-[#E8F1EE]'}`}>
                <span className={`h-1.5 w-1.5 rounded-full ${active ? 'bg-white' : t.dot}`} aria-hidden="true" />
                {t.label}
                {counts[t.metric] !== undefined && <span className={`tabular-nums ${active ? 'text-white/85' : 'text-[#6B7A73]'}`}><AnimatedCount value={counts[t.metric]!} showBump={false} /></span>}
              </button>
            );
          })}
        </div>
        <div className="ml-auto flex flex-wrap gap-2">
          <select aria-label="Department" value={department} onChange={e => setDepartment(e.target.value)} className="field h-9 px-3 text-[13px]">
            <option value="">All departments</option>
            {departments.map(d => <option key={d} value={d}>{d}</option>)}
          </select>
          <label className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#8A968F]" aria-hidden="true" />
            <input type="search" aria-label="Search recipients" placeholder="Search name, ID, campaign…" value={search}
              onChange={e => setSearch(e.target.value)} className="field h-9 w-64 pl-8 pr-3 text-[13px]" />
          </label>
        </div>
      </div>

      {notice && (
        <p role="status" className={`border-b px-5 py-2.5 text-[13px] ${notice.kind === 'ok' ? 'border-[#A6CBC4] bg-[#E2F0ED] text-[#074742]' : 'border-[#EBC7C7] bg-[#FBEFEF] text-[#A73535]'}`}>{notice.text}</p>
      )}
      {error && <p role="alert" className="border-b border-[#EBC7C7] bg-[#FBEFEF] px-5 py-3 text-[13px] text-[#A73535]">{error}</p>}
      {truncated && <p className="px-5 pt-3 text-[12px] text-[#9A5B13]">Showing the latest 2,000. Narrow the date range or pick a campaign to see the rest.</p>}

      <div className="max-h-[36rem] overflow-auto">
        <table className="w-full text-left text-[13px]">
          <thead className="sticky top-0 z-10 bg-white text-[11.5px] uppercase tracking-wide text-[#6B7A73] shadow-[0_1px_0_#DCE7E2]">
            <tr>
              <th scope="col" className="px-5 py-2.5 font-semibold">Employee</th>
              <th scope="col" className="px-4 py-2.5 font-semibold">Department</th>
              <th scope="col" className="px-4 py-2.5 font-semibold">Campaign</th>
              <th scope="col" className="px-4 py-2.5 font-semibold">Status</th>
              <th scope="col" className="px-4 py-2.5 font-semibold">Progress</th>
              <th scope="col" className="px-4 py-2.5 font-semibold">{tab.when}</th>
              {showReply && <th scope="col" className="px-4 py-2.5 font-semibold">Reply</th>}
              <th scope="col" className="px-4 py-2.5 text-right font-semibold">Actions</th>
            </tr>
          </thead>
          <tbody className={`transition-opacity duration-200 ${loading && rows.length > 0 ? 'opacity-60' : 'opacity-100'}`}>
            {loading && rows.length === 0 ? (
              Array.from({ length: 4 }, (_, i) => (
                <tr key={i} className="border-t border-[#EEF3F1]"><td colSpan={8} className="px-5 py-3.5"><div className="h-4 animate-pulse rounded bg-[#EEF3F1]" /></td></tr>
              ))
            ) : !visible.length ? (
              <tr><td colSpan={8} className="px-5 py-12 text-center text-[#56645C]">{rows.length ? 'No one matches this search.' : 'No recipients in this status for the selected period and filters.'}</td></tr>
            ) : visible.map(r => {
              const status = STATUS[r.status] || { label: r.status, style: STATUS.sent.style };
              return (
                <tr key={r.id} className={`border-t border-[#EEF3F1] align-middle hover:bg-[#F6FAF8] ${flashing.has(r.id) ? 'anim-row-flash' : ''}`}>
                  <td className="px-5 py-3">
                    <div className="font-medium text-[#18251F]">{r.employeeName}</div>
                    <div className="text-[11.5px] text-[#6B7A73]">{[r.employeeId, r.designation, r.maskedPhone].filter(Boolean).join(' · ')}</div>
                  </td>
                  <td className="px-4 py-3 text-[#445C59]">{r.department}</td>
                  <td className="px-4 py-3 text-[#445C59]">{r.campaign || '—'}</td>
                  <td className="px-4 py-3">
                    <span className={`inline-block rounded-full border px-2 py-0.5 text-[11.5px] font-medium ${status.style}`}>{status.label}</span>
                  </td>
                  <td className="px-4 py-3"><StepTrack row={r} /></td>
                  <td className="whitespace-nowrap px-4 py-3 tabular-nums text-[#445C59]">{when(r.eventAtIst) || '—'}</td>
                  {showReply && <td className="max-w-[22rem] whitespace-pre-line px-4 py-3 text-[#18251F]">{r.replyText}</td>}
                  <td className="px-4 py-3">
                    <div className="flex items-center justify-end gap-1.5">
                      {r.status === 'failed' && (
                        <button type="button" onClick={() => void resend(r)} disabled={resending.has(r.id)}
                          aria-label={`Send again to ${r.employeeName}`} title="Send again"
                          className="grid h-8 w-8 place-items-center rounded-lg border border-[#EBC7C7] bg-[#FDF0F0] text-[#B43838] hover:bg-[#F9E1E1] disabled:opacity-50">
                          <RotateCw className={`h-3.5 w-3.5 ${resending.has(r.id) ? 'animate-spin' : ''}`} aria-hidden="true" />
                        </button>
                      )}
                      <button type="button" onClick={() => setDetailsId(r.id)}
                        aria-label={`Details for ${r.employeeName}`} title="Details"
                        className="grid h-8 w-8 place-items-center rounded-lg border border-[#CDDDD9] bg-white text-[#074742] hover:bg-[#E8F1EE]">
                        <Info className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {details && <RecipientDetails row={details} onClose={() => setDetailsId(null)} onResend={row => void resend(row)} resending={resending.has(details.id)} />}
    </section>
  );
});
