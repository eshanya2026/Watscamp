import { Building2 } from 'lucide-react';
import { DepartmentCount } from '../types';

export function DepartmentBarChart({
  data,
}: {
  data: DepartmentCount[];
}) {
  const sorted = [...data].sort((a, b) => b.count - a.count);
  const maxVal = Math.max(1, ...sorted.map((item) => item.count));

  return (
    <section className="ops-card p-5 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-5">
        <div>
          <h2 className="section-title">Campaigns by department</h2>
          <p className="text-[13px] text-[#56645C] mt-0.5">
            Distinct launched runs targeting each hospital department, ordered largest first.
          </p>
        </div>
        <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[#445C59] bg-[#E7F0EE] border border-[#CDDDD9] rounded-full shadow-xs px-3 py-1 tabular-nums">
          <Building2 className="w-3.5 h-3.5 text-[#074742]" aria-hidden="true" />
          {sorted.length} {sorted.length === 1 ? 'department' : 'departments'}
        </span>
      </div>

      {sorted.length === 0 ? (
        <div className="py-10 text-center text-[14px] text-[#56645C]">
          No launched campaigns reached departments in this date range.
        </div>
      ) : (
        <div className="space-y-3.5">
          {sorted.map((item) => {
            const pct = Math.max(4, Math.round((item.count / maxVal) * 100));
            return (
              <div
                key={item.department}
                className="grid grid-cols-1 sm:grid-cols-[200px_1fr_64px] items-center gap-2 sm:gap-4"
              >
                <div className="text-[13.5px] font-medium text-[#18251F] truncate" title={item.department}>
                  {item.department}
                </div>
                <div className="h-3.5 rounded-full bg-[#E7F0EE] border border-[#CDDDD9] overflow-hidden shadow-inner">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-[#042E2B] via-[#074742] to-[#0D6B63] transition-all duration-300"
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <div className="text-[13.5px] font-semibold text-[#18251F] sm:text-right tabular-nums">
                  {item.count}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <p className="text-[13px] leading-[18px] text-[#56645C] mt-5 pt-4 border-t border-[#EBF0EB]">
        A campaign run targeting employees across multiple departments is counted once under each
        department it reached, so department totals may exceed the campaign total.
      </p>
    </section>
  );
}
