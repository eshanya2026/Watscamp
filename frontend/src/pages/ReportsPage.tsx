import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import type { LucideIcon } from 'lucide-react';
import { AlertTriangle, CheckCheck, Eye, Link2, Megaphone, Pause, Play, Radio, RefreshCw, Reply, Send, SlidersHorizontal } from 'lucide-react';
import { apiFetch } from '../api/client';
import { DashboardReportData, DateRangePreset } from '../types';
import { DateToolbar } from '../components/DateToolbar';
import { AnimatedCount } from '../components/AnimatedCount';
import { ReportRecipientList, RecipientListMetric } from '../components/ReportRecipientList';
import { useActivity } from '../context/ActivityContext';

const VALID_RANGES: DateRangePreset[] = ['today', 'yesterday', 'this_week', 'this_month', 'this_year', 'custom'];

interface StatusCard {
  key: string;
  label: string;
  value: number;
  icon: LucideIcon;
  /** Accent colour for the number, icon tile and progress bar. */
  color: string;
  tint: string;
  caption: string;
  /** Share of messages sent, drawn as a bar; omitted where it means nothing. */
  share?: number;
  list?: RecipientListMetric;
}

export function ReportsPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const rawRange = (searchParams.get('range') || 'this_month') as DateRangePreset;
  const rangeParam: DateRangePreset = VALID_RANGES.includes(rawRange) ? rawRange : 'this_month';
  const fromParam = searchParams.get('from') || '';
  const toParam = searchParams.get('to') || '';
  const deptParam = searchParams.get('department') || '';
  const campaignParam = searchParams.get('campaignId') || '';

  const { trackAction, updatePageState } = useActivity();
  const [report, setReport] = useState<(DashboardReportData & { shortLinks?: { count: number; totalClicks: number } }) | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [live, setLive] = useState(true);
  const [lastSyncedAt, setLastSyncedAt] = useState('');
  const [listMetric, setListMetric] = useState<RecipientListMetric>('all');
  const recipientSection = useRef<HTMLElement>(null);

  const filterQuery = (() => {
    const qs = new URLSearchParams({ range: rangeParam });
    if (rangeParam === 'custom' && fromParam && toParam) { qs.set('from', fromParam); qs.set('to', toParam); }
    if (deptParam) qs.set('department', deptParam);
    if (campaignParam) qs.set('campaignId', campaignParam);
    return qs.toString();
  })();

  const fetchReportData = useCallback(async (silent = false) => {
    if (!silent) { setLoading(true); setError(''); }
    try {
      setReport(await apiFetch<{ success: boolean } & DashboardReportData>(`/reports?${filterQuery}`));
      setLastSyncedAt(new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'Asia/Kolkata' }));
    } catch (err) {
      if (!silent) setError(err instanceof Error ? err.message : 'Unable to load reports.');
    } finally {
      if (!silent) setLoading(false);
    }
  }, [filterQuery]);

  useEffect(() => { void fetchReportData(false); }, [fetchReportData]);
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => void fetchReportData(true), 4000);
    return () => clearInterval(timer);
  }, [live, fetchReportData]);

  function updateFilters(updates: { range?: DateRangePreset; from?: string; to?: string; department?: string; campaignId?: string }) {
    const next = new URLSearchParams(searchParams);
    if (updates.range) {
      next.set('range', updates.range);
      if (updates.range === 'custom' && updates.from && updates.to) { next.set('from', updates.from); next.set('to', updates.to); }
      else { next.delete('from'); next.delete('to'); }
    }
    for (const key of ['department', 'campaignId'] as const) {
      const value = updates[key];
      if (value === undefined) continue;
      if (value) next.set(key, value); else next.delete(key);
    }
    setSearchParams(next);
    const parts: string[] = [];
    if (updates.range) parts.push(`range=${updates.range}${updates.from && updates.to ? ` (${updates.from} to ${updates.to})` : ''}`);
    if (updates.department !== undefined) parts.push(`department=${updates.department || 'All'}`);
    if (updates.campaignId !== undefined) parts.push(`campaignId=${updates.campaignId || 'All'}`);
    if (parts.length > 0) {
      trackAction('filter_reports', `Filtered Reports: ${parts.join(', ')}`, {
        range: updates.range || rangeParam,
        from: updates.from ?? fromParam,
        to: updates.to ?? toParam,
        department: updates.department ?? deptParam,
        campaignId: updates.campaignId ?? campaignParam,
      });
    }
  }

  function showRecipients(metric: RecipientListMetric) {
    setListMetric(metric);
  }

  const kpis = report?.kpis;
  const sent = kpis?.messagesSent ?? 0;
  const delivered = kpis?.messagesDelivered ?? 0;
  const read = kpis?.messagesRead ?? 0;
  const failed = kpis?.messagesFailed ?? 0;
  const replies = kpis?.repliesReceived ?? 0;
  const pct = (n: number) => (sent > 0 ? Math.min(100, Math.round((n / sent) * 100)) : 0);
  const campaigns = report?.filters?.campaigns || [];
  const campaignTitle = campaigns.find(c => c.campaignId === campaignParam)?.title;

  useEffect(() => {
    updatePageState({
      range: rangeParam,
      from: fromParam || undefined,
      to: toParam || undefined,
      department: deptParam || undefined,
      campaignId: campaignParam || undefined,
      campaignTitle: campaignTitle || undefined,
      listMetric,
    });
  }, [rangeParam, fromParam, toParam, deptParam, campaignParam, campaignTitle, listMetric, updatePageState]);

  const cards: StatusCard[] = [
    { key: 'campaigns', label: 'Campaigns', value: kpis?.totalCampaigns ?? 0, icon: Megaphone, color: '#18251F', tint: '#EEF3F1', caption: 'Launched runs' },
    { key: 'sent', label: 'Sent', value: sent, icon: Send, color: '#074742', tint: '#E2F0ED', caption: 'Dispatched to WhatsApp', share: sent ? 100 : 0, list: 'sent' },
    { key: 'delivered', label: 'Delivered', value: delivered, icon: CheckCheck, color: '#0D9488', tint: '#E2F5F2', caption: sent ? `${pct(delivered)}% of sent` : 'Handset receipts', share: pct(delivered), list: 'delivered' },
    { key: 'read', label: 'Read', value: read, icon: Eye, color: '#2563EB', tint: '#EFF6FF', caption: sent ? `${pct(read)}% read rate` : 'Read receipts', share: pct(read), list: 'read' },
    { key: 'failed', label: 'Failed', value: failed, icon: AlertTriangle, color: '#B43838', tint: '#FDF0F0', caption: failed ? `${pct(failed)}% of sent` : 'No delivery failures', share: pct(failed), list: 'failed' },
    { key: 'replies', label: 'Replies', value: replies, icon: Reply, color: '#6D28D9', tint: '#F5F0FF', caption: sent ? `${pct(replies)}% response rate` : 'Attributed replies', share: pct(replies), list: 'replies' },
    ...(report?.shortLinks && report.shortLinks.count > 0
      ? [{
          key: 'link_clicks',
          label: 'Link Clicks',
          value: report.shortLinks.totalClicks,
          icon: Link2,
          color: '#0369A1',
          tint: '#E0F2FE',
          caption: `${report.shortLinks.count} shortlink${report.shortLinks.count === 1 ? '' : 's'} tracked`,
        }]
      : []),
  ];

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="page-title">Reports</h1>
          <p className="mt-1 text-[14px] text-[#56645C]">Live message status, and who has received, read, or replied to each campaign.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center gap-2 rounded-full border border-[#A6CBC4] bg-[#E2F0ED] px-3 py-1.5 text-[12.5px] font-medium tabular-nums text-[#074742] shadow-sm">
            <span className="relative flex h-2 w-2" aria-hidden="true">
              {live && <span className="live-radar-ring absolute inset-0 rounded-full bg-[#074742]" />}
              <span className={`relative h-2 w-2 rounded-full ${live ? 'bg-[#074742]' : 'bg-[#8A968F]'}`} />
            </span>
            {live ? 'Live' : 'Paused'}
            {lastSyncedAt && <span className="text-[#445C59]">· updated {lastSyncedAt}</span>}
          </div>
          <button type="button" onClick={() => setLive(v => !v)} className="btn-secondary h-8 px-3 text-[12.5px]">
            {live ? <Pause className="h-3.5 w-3.5" aria-hidden="true" /> : <Play className="h-3.5 w-3.5" aria-hidden="true" />}
            {live ? 'Pause live' : 'Resume live'}
          </button>
          <button type="button" onClick={() => void fetchReportData(false)} className="btn-secondary h-8 px-3 text-[12.5px]" aria-label="Refresh reports now">
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> Refresh
          </button>
          <button type="button" onClick={() => navigate('/live')} className="btn-secondary h-8 border-[#A6CBC4] px-3 text-[12.5px] text-[#074742] hover:bg-[#E2F0ED]">
            <Radio className="h-3.5 w-3.5" aria-hidden="true" /> Live Monitor
          </button>
        </div>
      </header>

      {/* 1. Filters */}
      <section aria-labelledby="report-filters-title" className="space-y-3">
        <h2 id="report-filters-title" className="flex items-center gap-2 text-[13px] font-semibold uppercase tracking-wide text-[#56645C]">
          <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" /> Filters
        </h2>
        <DateToolbar preset={rangeParam} fromDate={fromParam} toDate={toParam}
          onChange={next => updateFilters({ range: next.range, from: next.from, to: next.to })} />
        <div className="ops-card flex flex-wrap items-end gap-4 px-4 py-3.5">
          <label className="flex w-full sm:w-auto sm:min-w-[14rem] flex-1 flex-col gap-1 text-[12px] font-medium text-[#56645C]">
            Campaign
            <select value={campaignParam} onChange={e => updateFilters({ campaignId: e.target.value })} className="field h-9 px-3 text-[13px] text-[#18251F]">
              <option value="">All campaigns</option>
              {campaigns.map(c => <option key={c.campaignId} value={c.campaignId}>{c.title}</option>)}
            </select>
          </label>
          <label className="flex w-full sm:w-auto sm:min-w-[14rem] flex-1 flex-col gap-1 text-[12px] font-medium text-[#56645C]">
            Department
            <select value={deptParam} onChange={e => updateFilters({ department: e.target.value })} className="field h-9 px-3 text-[13px] text-[#18251F]">
              <option value="">All departments</option>
              {(report?.filters?.departments || []).map(d => <option key={d} value={d}>{d}</option>)}
            </select>
          </label>
          {(deptParam || campaignParam) && (
            <button type="button" onClick={() => updateFilters({ department: '', campaignId: '' })} className="btn-secondary h-9 px-3 text-[12.5px]">
              Clear filters
            </button>
          )}
        </div>
      </section>

      {error && <div role="alert" className="rounded-[10px] border border-[#EBC7C7] bg-[#FBEFEF] p-4 text-[13.5px] text-[#A73535]">{error}</div>}

      {/* 2. Live message status */}
      <section aria-labelledby="live-status-title" className="space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id="live-status-title" className="text-[16px] font-semibold text-[#18251F]">Live message status</h2>
          <p className="text-[12.5px] text-[#56645C]">
            {campaignTitle ? `Campaign: ${campaignTitle}` : 'All campaigns'}{deptParam && ` · ${deptParam}`} · click a card to see the people
          </p>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3 xl:grid-cols-[repeat(auto-fit,minmax(175px,1fr))]">
          {cards.map(card => {
            const Icon = card.icon;
            const active = card.list !== undefined && card.list === listMetric;
            const body = (
              <>
                <div className="flex items-center justify-between">
                  <span className="text-[13px] font-medium text-[#445C59]">{card.label}</span>
                  <span className="grid h-8 w-8 place-items-center rounded-lg" style={{ background: card.tint, color: card.color }}>
                    <Icon className="h-4 w-4" aria-hidden="true" />
                  </span>
                </div>
                <div className="mt-2 text-[32px] font-semibold leading-[38px]" style={{ color: card.color }}>
                  {loading && !kpis ? '—' : <AnimatedCount value={card.value} />}
                </div>
                <div className="mt-1 text-[12px] tabular-nums text-[#56645C]">{card.caption}</div>
                {card.share !== undefined && (
                  <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-[#EEF3F1]" aria-hidden="true">
                    <div className="h-full rounded-full transition-[width] duration-700 ease-out" style={{ width: `${card.share}%`, background: card.color }} />
                  </div>
                )}
              </>
            );
            return card.list ? (
              <button key={card.key} type="button" onClick={() => showRecipients(card.list!)} aria-pressed={active}
                aria-label={`${card.label}: ${card.value}. Show these recipients`}
                className={`cursor-pointer rounded-2xl border p-5 text-left transition-[background-color,border-color,box-shadow] duration-300 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#074742]/30 ${
                  active
                    ? 'border-[#89BFB6] bg-[#EFF7F5] shadow-[0_8px_20px_-6px_rgba(7,71,66,0.14)]'
                    : 'border-[#CDDDD9] bg-white shadow-[0_4px_14px_-2px_rgba(4,42,38,0.08)] hover:border-[#9EC6BF] hover:bg-[#FAFDFC] hover:shadow-[0_8px_18px_-4px_rgba(4,42,38,0.11)]'
                }`}>
                {body}
              </button>
            ) : <div key={card.key} className="ops-card p-5">{body}</div>;
          })}
        </div>
      </section>

      {/* 3. Recipient status */}
      <ReportRecipientList ref={recipientSection} metric={listMetric} onMetricChange={setListMetric} filterQuery={filterQuery} live={live} />
    </div>
  );
}
