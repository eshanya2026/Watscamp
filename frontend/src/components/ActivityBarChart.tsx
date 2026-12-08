import { useEffect, useState } from 'react';
import { BarChart3, Table2 } from 'lucide-react';
import { ActivityBucket } from '../types';

const SERIES_META = [
  { key: 'sent' as const, label: 'Sent', color: '#0F766E', swatchClass: 'bg-[#0F766E]' },
  { key: 'read' as const, label: 'Read', color: '#2563EB', swatchClass: 'bg-[#2563EB]' },
  { key: 'failed' as const, label: 'Failed', color: '#B43838', swatchClass: 'bg-[#B43838]' },
  { key: 'replies' as const, label: 'Replies', color: '#6D28D9', swatchClass: 'bg-[#6D28D9]' },
];

function niceScale(maxVal: number, ticks = 4): { top: number; steps: number[] } {
  if (maxVal <= 0) return { top: 4, steps: [4, 3, 2, 1, 0] };
  const rough = maxVal / ticks;
  const pow = Math.pow(10, Math.floor(Math.log10(rough)));
  const frac = rough / pow;
  const niceStep = frac <= 1 ? pow : frac <= 2 ? 2 * pow : frac <= 5 ? 5 * pow : 10 * pow;
  const top = Math.max(ticks, Math.ceil(maxVal / niceStep) * niceStep);
  const steps: number[] = [];
  for (let v = top; v >= 0; v -= top / ticks) {
    steps.push(Math.round(v));
  }
  return { top, steps };
}

export function ActivityBarChart({
  data,
  granularity,
  onGranularityChange,
}: {
  data: ActivityBucket[];
  granularity: 'day' | 'month';
  onGranularityChange: (mode: 'day' | 'month') => void;
}) {
  const [viewMode, setViewMode] = useState<'chart' | 'table'>('chart');
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  useEffect(() => {
    setActiveIndex(null);
  }, [data, granularity]);

  const seriesTotals = {
    sent: data.reduce((acc, b) => acc + b.sent, 0),
    read: data.reduce((acc, b) => acc + b.read, 0),
    failed: data.reduce((acc, b) => acc + b.failed, 0),
    replies: data.reduce((acc, b) => acc + b.replies, 0),
  };

  const maxData = Math.max(
    1,
    ...data.flatMap((b) => [b.sent, b.read, b.failed, b.replies])
  );
  const { top, steps } = niceScale(maxData, 4);
  const activeBucket = activeIndex !== null ? data[activeIndex] ?? null : null;

  const labelStep = data.length > 16 ? Math.ceil(data.length / 10) : 1;

  function handleKeyDown(idx: number, e: React.KeyboardEvent) {
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      setActiveIndex(Math.min(data.length - 1, idx + 1));
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setActiveIndex(Math.max(0, idx - 1));
    } else if (e.key === 'Escape') {
      setActiveIndex(null);
    }
  }

  return (
    <section className="ops-card p-5 md:p-6">
      {/* Header Row */}
      <div className="flex flex-wrap items-start justify-between gap-4 mb-5">
        <div>
          <h2 className="section-title">Campaign activity</h2>
          <p className="text-[13px] text-[#56645C] mt-0.5">
            Delivery milestones and inbound replies by event timestamp ({granularity === 'day' ? 'daily' : 'monthly'} buckets).
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Day / Month toggle */}
          <div
            role="group"
            aria-label="Bucket granularity"
            className="inline-flex items-center p-1 rounded-xl bg-[#EEF3F2] border border-[#D8E3E0] shadow-xs"
          >
            <button
              type="button"
              onClick={() => onGranularityChange('day')}
              aria-pressed={granularity === 'day'}
              className={`h-8 px-3 rounded-lg text-[13px] font-medium transition-all ${
                granularity === 'day'
                  ? 'bg-white text-[#162624] shadow-sm border border-[#D8E3E0]'
                  : 'text-[#526663] hover:text-[#162624]'
              }`}
            >
              Day
            </button>
            <button
              type="button"
              onClick={() => onGranularityChange('month')}
              aria-pressed={granularity === 'month'}
              className={`h-8 px-3 rounded-lg text-[13px] font-medium transition-all ${
                granularity === 'month'
                  ? 'bg-white text-[#162624] shadow-sm border border-[#D8E3E0]'
                  : 'text-[#526663] hover:text-[#162624]'
              }`}
            >
              Month
            </button>
          </div>

          {/* Chart / Data-table alternative toggle */}
          <div
            role="group"
            aria-label="Visualization view"
            className="inline-flex items-center p-1 rounded-xl bg-[#EEF3F2] border border-[#D8E3E0] shadow-xs"
          >
            <button
              type="button"
              onClick={() => setViewMode('chart')}
              aria-pressed={viewMode === 'chart'}
              aria-label="Chart view"
              className={`h-8 px-2.5 rounded-lg text-[13px] font-medium inline-flex items-center gap-1.5 transition-all ${
                viewMode === 'chart'
                  ? 'bg-white text-[#162624] shadow-sm border border-[#D8E3E0]'
                  : 'text-[#526663] hover:text-[#162624]'
              }`}
            >
              <BarChart3 className="w-3.5 h-3.5" aria-hidden="true" />
              Chart
            </button>
            <button
              type="button"
              onClick={() => setViewMode('table')}
              aria-pressed={viewMode === 'table'}
              aria-label="Data table view"
              className={`h-8 px-2.5 rounded-lg text-[13px] font-medium inline-flex items-center gap-1.5 transition-all ${
                viewMode === 'table'
                  ? 'bg-white text-[#162624] shadow-sm border border-[#D8E3E0]'
                  : 'text-[#526663] hover:text-[#162624]'
              }`}
            >
              <Table2 className="w-3.5 h-3.5" aria-hidden="true" />
              Table
            </button>
          </div>
        </div>
      </div>

      {/* Series Legend + Active Bucket Readout */}
      <div className="flex flex-wrap items-center justify-between gap-3 mb-5 pb-3 border-b border-[#EBF0EB] min-h-[38px]">
        <div className="flex flex-wrap items-center gap-4 text-[13px]">
          {SERIES_META.map((s) => (
            <div key={s.key} className="inline-flex items-center gap-2">
              <span className={`w-2.5 h-2.5 rounded-[3px] ${s.swatchClass}`} aria-hidden="true" />
              <span className="text-[#56645C]">{s.label}</span>
              <span className="font-semibold text-[#18251F] tabular-nums">
                {seriesTotals[s.key].toLocaleString('en-IN')}
              </span>
            </div>
          ))}
        </div>

        {activeBucket && (
          <div
            role="status"
            className="text-[12.5px] bg-[#E6F4F1] text-[#162624] border border-[#B2D3CE] rounded-xl shadow-sm px-3 py-1 tabular-nums flex flex-wrap items-center gap-2.5"
          >
            <span className="font-semibold text-[#0F766E]">{activeBucket.fullDateLabel || activeBucket.label}</span>
            <span>Sent {activeBucket.sent}</span>
            <span>Read {activeBucket.read}</span>
            <span className="text-[#B43838]">Failed {activeBucket.failed}</span>
            <span>Replies {activeBucket.replies}</span>
          </div>
        )}
      </div>

      {viewMode === 'chart' ? (
        data.length === 0 ? (
          <div className="h-[320px] flex items-center justify-center text-[14px] text-[#56645C]">
            No activity periods in this date range.
          </div>
        ) : (
          <div className="overflow-x-auto pb-1">
            <div className="min-w-[540px]">
              {/* 320px plotting area */}
              <div className="relative h-[320px] pl-12 pr-2 pt-3 pb-8">
                {/* Horizontal gridlines */}
                <div className="absolute inset-0 left-12 right-2 top-3 bottom-8 pointer-events-none flex flex-col justify-between">
                  {steps.map((tick) => (
                    <div key={tick} className="relative flex items-center w-full">
                      <span className="absolute -left-12 w-10 text-right text-[11.5px] text-[#56645C] tabular-nums">
                        {tick}
                      </span>
                      <div className="w-full border-t border-dashed border-[#E4EAE5]" />
                    </div>
                  ))}
                </div>

                {/* Columns */}
                <div
                  className="relative h-full flex items-end gap-1.5"
                  onMouseLeave={() => setActiveIndex(null)}
                >
                  {data.map((bucket, idx) => {
                    const isFocused = activeIndex === idx;
                    const showLabel =
                      idx % labelStep === 0 || idx === data.length - 1;
                    return (
                      <div
                        key={bucket.key}
                        tabIndex={0}
                        role="button"
                        aria-label={`${bucket.fullDateLabel || bucket.label}: Sent ${bucket.sent}, Read ${bucket.read}, Failed ${bucket.failed}, Replies ${bucket.replies}`}
                        onMouseEnter={() => setActiveIndex(idx)}
                        onFocus={() => setActiveIndex(idx)}
                        onBlur={() => setActiveIndex(null)}
                        onKeyDown={(e) => handleKeyDown(idx, e)}
                        className={`relative flex-1 min-w-[20px] h-full flex flex-col justify-end rounded-[6px] px-0.5 outline-none transition-colors ${
                          isFocused ? 'bg-[#E8F1EC]/70' : 'hover:bg-[#F1F4F0]/80'
                        }`}
                      >
                        <div className="h-full w-full flex items-end justify-center gap-[2px] md:gap-[3px]">
                          {SERIES_META.map((series) => {
                            const val = bucket[series.key];
                            const pct = val > 0 ? Math.max(2.5, (val / top) * 100) : 0;
                            return (
                              <div
                                key={series.key}
                                className="flex-1 max-w-[11px] h-full flex items-end"
                              >
                                {val > 0 ? (
                                  <div
                                    className="w-full rounded-t-[3px] transition-all duration-200"
                                    style={{
                                      height: `${pct}%`,
                                      backgroundColor: series.color,
                                    }}
                                  />
                                ) : (
                                  <div className="w-full h-[2px] bg-[#E4EAE5]" />
                                )}
                              </div>
                            );
                          })}
                        </div>

                        <span
                          className={`absolute -bottom-6 left-1/2 -translate-x-1/2 whitespace-nowrap text-[11px] text-[#56645C] tabular-nums ${
                            showLabel ? 'opacity-100' : 'opacity-0 pointer-events-none'
                          }`}
                        >
                          {bucket.label}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        )
      ) : (
        <div className="overflow-x-auto max-h-[360px] overflow-y-auto border border-[#D8E3E0] rounded-xl shadow-md">
          <table className="w-full text-left border-collapse text-[13px]">
            <thead className="bg-[#F1F4F0] text-[#56645C] sticky top-0">
              <tr>
                <th className="py-2.5 px-4 font-medium border-b border-[#DCE3DD]">Period</th>
                <th className="py-2.5 px-4 font-medium border-b border-[#DCE3DD] text-right">Sent</th>
                <th className="py-2.5 px-4 font-medium border-b border-[#DCE3DD] text-right">Read</th>
                <th className="py-2.5 px-4 font-medium border-b border-[#DCE3DD] text-right">Failed</th>
                <th className="py-2.5 px-4 font-medium border-b border-[#DCE3DD] text-right">Replies</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#EBF0EB] bg-white">
              {data.map((b) => (
                <tr key={b.key} className="hover:bg-[#F7F8F5]">
                  <td className="py-2 px-4 font-medium text-[#18251F]">{b.fullDateLabel || b.label}</td>
                  <td className="py-2 px-4 text-right tabular-nums text-[#176344] font-medium">{b.sent}</td>
                  <td className="py-2 px-4 text-right tabular-nums text-[#2563EB]">{b.read}</td>
                  <td className="py-2 px-4 text-right tabular-nums text-[#A73535]">{b.failed}</td>
                  <td className="py-2 px-4 text-right tabular-nums text-[#6D28D9]">{b.replies}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
