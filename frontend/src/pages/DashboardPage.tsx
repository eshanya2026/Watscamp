import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { CheckCheck, Megaphone, MessageSquareReply, Send } from 'lucide-react';
import { apiFetch } from '../api/client';
import { DashboardReportData, DateRangePreset } from '../types';
import { DateToolbar } from '../components/DateToolbar';
import { ActivityBarChart } from '../components/ActivityBarChart';
import { DepartmentBarChart } from '../components/DepartmentBarChart';

const VALID_RANGES: DateRangePreset[] = [
  'today',
  'yesterday',
  'this_week',
  'this_month',
  'this_year',
  'custom',
];

export function DashboardPage() {
  const [searchParams, setSearchParams] = useSearchParams();

  const rawRange = (searchParams.get('range') || 'this_month') as DateRangePreset;
  const preset: DateRangePreset = VALID_RANGES.includes(rawRange) ? rawRange : 'this_month';
  const fromParam = searchParams.get('from') || '';
  const toParam = searchParams.get('to') || '';
  const granularityParam = searchParams.get('granularity') === 'month' ? 'month' : 'day';

  const [data, setData] = useState<DashboardReportData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    async function load() {
      setLoading(true);
      setError('');
      try {
        const qs = new URLSearchParams();
        qs.set('range', preset);
        qs.set('granularity', granularityParam);
        if (preset === 'custom' && fromParam && toParam) {
          qs.set('from', fromParam);
          qs.set('to', toParam);
        }
        const res = await apiFetch<{ success: boolean } & DashboardReportData>(
          `/dashboard?${qs.toString()}`
        );
        if (active) setData(res);
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : 'Unable to load dashboard.');
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => {
      active = false;
    };
  }, [preset, fromParam, toParam, granularityParam]);

  function handleRangeChange(nextRange: { range: DateRangePreset; from?: string; to?: string }) {
    const next = new URLSearchParams(searchParams);
    next.set('range', nextRange.range);
    if (nextRange.range === 'custom' && nextRange.from && nextRange.to) {
      next.set('from', nextRange.from);
      next.set('to', nextRange.to);
    } else {
      next.delete('from');
      next.delete('to');
    }
    setSearchParams(next);
  }

  function handleGranularityChange(nextGranularity: 'day' | 'month') {
    const next = new URLSearchParams(searchParams);
    next.set('granularity', nextGranularity);
    setSearchParams(next);
  }

  const kpis = data?.kpis ?? {
    totalCampaigns: 0,
    messagesSent: 0,
    messagesRead: 0,
    messagesFailed: 0,
    repliesReceived: 0,
  };

  const sentCount = kpis.messagesSent;
  const readRate = sentCount > 0 ? Math.round((kpis.messagesRead / sentCount) * 100) : 0;
  const replyRate = sentCount > 0 ? Math.round((kpis.repliesReceived / sentCount) * 100) : 0;

  const cards = [
    {
      label: 'Total campaigns',
      value: kpis.totalCampaigns,
      meta: data?.dateRange?.label || 'Launched runs',
      icon: Megaphone,
      iconBg: 'bg-[#E6F4F1] text-[#0F766E]',
    },
    {
      label: 'Messages sent',
      value: kpis.messagesSent,
      meta:
        kpis.messagesFailed > 0
          ? `${kpis.messagesFailed} failed deliveries`
          : 'Unique delivery milestones',
      icon: Send,
      iconBg: 'bg-[#E6F4F1] text-[#0F766E]',
    },
    {
      label: 'Messages read',
      value: kpis.messagesRead,
      meta: sentCount > 0 ? `${readRate}% read rate` : 'Awaiting deliveries',
      icon: CheckCheck,
      iconBg: 'bg-[#EFF6FF] text-[#2563EB]',
    },
    {
      label: 'Replies received',
      value: kpis.repliesReceived,
      meta: sentCount > 0 ? `${replyRate}% response rate` : 'Attributed staff replies',
      icon: MessageSquareReply,
      iconBg: 'bg-[#F5F3FF] text-[#6D28D9]',
    },
  ];

  return (
    <div className="space-y-6">
      {/* Page Header */}
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="page-title">Dashboard</h1>
          <p className="text-[14px] text-[#526663] mt-1">
            Hospital WhatsApp broadcast performance and department reach.
          </p>
        </div>
        <div className="text-[12.5px] font-medium text-[#526663] bg-white border border-[#D8E3E0] rounded-full shadow-sm px-3.5 py-1.5 tabular-nums">
          Timezone: Asia/Kolkata (IST)
        </div>
      </header>

      {/* Four equal-width KPI cards (2-col mobile, 4-col desktop, 16px gap) */}
      <section aria-label="Key metrics" className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        {cards.map((card) => {
          const Icon = card.icon;
          return (
            <div key={card.label} className="ops-card p-5 flex flex-col justify-between gap-3">
              <div className="flex items-start justify-between gap-2">
                <span className="text-[13px] font-medium text-[#526663] leading-[18px]">
                  {card.label}
                </span>
                <span
                  className={`w-9 h-9 rounded-xl shadow-sm flex items-center justify-center shrink-0 ${card.iconBg}`}
                >
                  <Icon className="w-4 h-4" aria-hidden="true" />
                </span>
              </div>

              <div>
                <div className="text-[30px] leading-[36px] font-semibold text-[#18251F] tabular-nums tracking-[-0.02em]">
                  {loading && !data ? '—' : card.value.toLocaleString('en-IN')}
                </div>
                <div className="text-[12.5px] text-[#56645C] mt-1 truncate tabular-nums">
                  {card.meta}
                </div>
              </div>
            </div>
          );
        })}
      </section>

      {/* Global Date Toolbar directly below KPI cards */}
      <DateToolbar
        preset={preset}
        fromDate={fromParam}
        toDate={toParam}
        onChange={handleRangeChange}
      />

      {error && (
        <div
          role="alert"
          className="text-[13.5px] text-[#A73535] bg-[#FBEFEF] border border-[#EBC7C7] rounded-[10px] p-4"
        >
          {error}
        </div>
      )}

      {/* Campaign Activity Chart */}
      <ActivityBarChart
        data={data?.activitySeries || []}
        granularity={granularityParam}
        onGranularityChange={handleGranularityChange}
      />

      {/* Campaigns by Department Chart */}
      <DepartmentBarChart data={data?.campaignsByDepartment || []} />
    </div>
  );
}
