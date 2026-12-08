import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Search, X } from 'lucide-react';

interface MultiSelectDropdownProps {
  label: string;
  options: string[];
  selected: string[];
  onChange: (next: string[]) => void;
}

export function MultiSelectDropdown({
  label,
  options,
  selected,
  onChange,
}: MultiSelectDropdownProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handleOutside(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    function handleKey(e: KeyboardEvent) {
      if (e.key === 'Escape') setOpen(false);
    }
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleKey);
    };
  }, []);

  const filtered = options.filter((o) =>
    o.toLowerCase().includes(query.trim().toLowerCase())
  );

  function toggleOption(opt: string) {
    if (selected.includes(opt)) {
      onChange(selected.filter((x) => x !== opt));
    } else {
      onChange([...selected, opt]);
    }
  }

  return (
    <div className="relative" ref={containerRef}>
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="listbox"
        onClick={() => setOpen((p) => !p)}
        className="field w-full h-10 px-3 flex items-center justify-between gap-2 text-[13px] text-[#18251F] cursor-pointer"
      >
        <span className="truncate">
          {selected.length === 0 ? (
            <span className="text-[#56645C]">{label}: All</span>
          ) : (
            <span>
              {label}: <strong className="text-[#0F766E]">{selected.length}</strong>
            </span>
          )}
        </span>
        <div className="flex items-center gap-1 shrink-0">
          {selected.length > 0 && (
            <span
              role="button"
              tabIndex={0}
              aria-label={`Clear ${label} filter`}
              onClick={(e) => {
                e.stopPropagation();
                onChange([]);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.stopPropagation();
                  onChange([]);
                }
              }}
              className="p-0.5 rounded hover:bg-[#F1F4F0] text-[#56645C]"
            >
              <X className="w-3.5 h-3.5" />
            </span>
          )}
          <ChevronDown className="w-4 h-4 text-[#56645C]" />
        </div>
      </button>

      {open && (
        <div className="absolute left-0 right-0 mt-2 z-40 bg-white border border-[#D8E3E0] rounded-2xl shadow-lg p-2.5 anim-rise">
          <div className="relative mb-2">
            <Search className="w-3.5 h-3.5 text-[#56645C] absolute left-2.5 top-2.5" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`Filter ${label.toLowerCase()}...`}
              className="field w-full h-8 pl-8 pr-2.5 text-[13px]"
            />
          </div>
          <div className="max-h-52 overflow-y-auto space-y-0.5" role="listbox" aria-multiselectable="true">
            {filtered.length === 0 ? (
              <div className="py-3 text-center text-[12px] text-[#56645C]">No matches</div>
            ) : (
              filtered.map((opt) => {
                const checked = selected.includes(opt);
                return (
                  <label
                    key={opt}
                    className={`flex items-center gap-2 px-2.5 py-1.5 rounded-lg cursor-pointer text-[13px] ${
                      checked ? 'bg-[#E6F4F1] text-[#0F766E] font-medium' : 'text-[#162624] hover:bg-[#F3F6F5]'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleOption(opt)}
                      className="accent-[#0F766E] rounded"
                    />
                    <span className="truncate">{opt}</span>
                  </label>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
