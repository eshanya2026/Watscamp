import { useEffect, useState } from 'react';
import { CalendarDays } from 'lucide-react';
import { DateRangePreset } from '../types';

interface DateToolbarProps {
  preset: DateRangePreset;
  fromDate: string;
  toDate: string;
  onChange: (next: { range: DateRangePreset; from?: string; to?: string }) => void;
}

const PRESETS: Array<{ id: DateRangePreset; label: string }> = [
  { id: 'today', label: 'Today' },
  { id: 'yesterday', label: 'Yesterday' },
  { id: 'this_week', label: 'This Week' },
  { id: 'this_month', label: 'This Month' },
  { id: 'this_year', label: 'This Year' },
  { id: 'custom', label: 'Custom' },
];

export function DateToolbar({ preset, fromDate, toDate, onChange }: DateToolbarProps) {
  const [showCustom, setShowCustom] = useState(preset === 'custom');
  const [draftFrom, setDraftFrom] = useState(fromDate);
  const [draftTo, setDraftTo] = useState(toDate);
  const [error, setError] = useState('');

  useEffect(() => {
    setDraftFrom(fromDate);
    setDraftTo(toDate);
    setShowCustom(preset === 'custom');
  }, [preset, fromDate, toDate]);

  function handleSelectPreset(id: DateRangePreset) {
    setError('');
    if (id === 'custom') {
      setShowCustom(true);
      return;
    }
    setShowCustom(false);
    onChange({ range: id });
  }

  function handleApplyCustom() {
    if (!draftFrom || !draftTo) {
      setError('Select both From and To dates.');
      return;
    }
    if (draftFrom > draftTo) {
      setError('From date must be on or before To date.');
      return;
    }
    setError('');
    onChange({ range: 'custom', from: draftFrom, to: draftTo });
  }

  function handleCancelCustom() {
    setError('');
    setDraftFrom(fromDate);
    setDraftTo(toDate);
    if (preset !== 'custom') {
      setShowCustom(false);
    }
  }

  return (
    <div className="ops-card px-4 py-3.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="group"
          aria-label="Date range filter"
          className="flex flex-wrap items-center gap-2"
        >
          {PRESETS.map((item) => {
            const active = item.id === 'custom' ? showCustom : !showCustom && preset === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={active}
                onClick={() => handleSelectPreset(item.id)}
                className={`h-9 px-3.5 rounded-xl text-[13px] font-medium transition-all cursor-pointer ${
                  active
                    ? 'bg-gradient-to-r from-[#0B554F] via-[#063834] to-[#032220] text-white shadow-md'
                    : 'bg-[#EEF4F2] text-[#0F2321] border border-[#CDDDD9] shadow-xs hover:bg-[#E2F0ED] hover:border-[#7DB8B0]'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </div>

        <div className="inline-flex items-center gap-2 text-[13px] text-[#445C59] tabular-nums">
          <CalendarDays className="w-4 h-4 text-[#074742]" aria-hidden="true" />
          <span>{fromDate && toDate ? `${fromDate} to ${toDate} · IST` : 'Asia/Kolkata (IST)'}</span>
        </div>
      </div>

      {showCustom && (
        <div className="mt-3 pt-3 border-t border-[#D8E3E0] flex flex-wrap items-end gap-3 anim-rise">
          <div>
            <label htmlFor="date-from" className="block text-[12px] font-medium text-[#56645C] mb-1">
              From
            </label>
            <input
              id="date-from"
              type="date"
              value={draftFrom}
              onChange={(e) => setDraftFrom(e.target.value)}
              className="field h-9 px-3 text-[13px]"
            />
          </div>
          <div>
            <label htmlFor="date-to" className="block text-[12px] font-medium text-[#56645C] mb-1">
              To
            </label>
            <input
              id="date-to"
              type="date"
              value={draftTo}
              onChange={(e) => setDraftTo(e.target.value)}
              className="field h-9 px-3 text-[13px]"
            />
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={handleApplyCustom} className="btn-primary h-9 px-4 text-[13px]">
              Apply
            </button>
            <button type="button" onClick={handleCancelCustom} className="btn-secondary h-9 px-3.5 text-[13px]">
              Cancel
            </button>
          </div>
          {error && (
            <p role="alert" className="text-[13px] text-[#A73535] w-full">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
