import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Download,
  FileDown,
  LayoutList,
  LogIn,
  Megaphone,
  MessageSquare,
  Monitor,
  RefreshCw,
  Search,
  ShieldCheck,
  Table2,
  X,
} from 'lucide-react';
import { apiFetch, getStoredToken } from '../api/client';
import { useAuth } from '../context/AuthContext';

interface AuditLogRow {
  _id: string;
  actorId: string;
  actorName: string;
  actorRole: string;
  category: string;
  action: string;
  resourceType: string;
  resourceId: string;
  details: string;
  timestampIst: string;
  ipAddress?: string;
}

interface AuditUserOption {
  userId: string;
  name: string;
  role: string;
  email: string;
}

const CATEGORY_TABS = [
  { key: 'all', label: 'All Activity', icon: Activity },
  { key: 'auth', label: 'Login & Logout', icon: LogIn },
  { key: 'screen', label: 'Screens & Clicks', icon: Monitor },
  { key: 'campaign', label: 'Campaign Changes', icon: Megaphone },
  { key: 'chatbot', label: 'Chatbot Questions', icon: MessageSquare },
  { key: 'report', label: 'Report Downloads', icon: FileDown },
] as const;

function getCategoryStyle(category: string) {
  switch (category) {
    case 'auth':
      return {
        badge: 'bg-[#EFF6FF] text-[#1D4ED8] border-[#BFDBFE]',
        dot: 'bg-[#2563EB]',
        ring: 'ring-[#DBEAFE]',
        label: 'Session',
      };
    case 'campaign':
      return {
        badge: 'bg-[#E2F0ED] text-[#074742] border-[#A6CBC4]',
        dot: 'bg-[#074742]',
        ring: 'ring-[#CCE5DF]',
        label: 'Campaign',
      };
    case 'chatbot':
      return {
        badge: 'bg-[#F5F0FF] text-[#6D28D9] border-[#DDD6FE]',
        dot: 'bg-[#7C3AED]',
        ring: 'ring-[#EDE9FE]',
        label: 'Chatbot',
      };
    case 'report':
      return {
        badge: 'bg-[#FEF3C7] text-[#92400E] border-[#FDE68A]',
        dot: 'bg-[#D97706]',
        ring: 'ring-[#FEF3C7]',
        label: 'Report',
      };
    default:
      return {
        badge: 'bg-[#F1F5F9] text-[#334155] border-[#CBD5E1]',
        dot: 'bg-[#64748B]',
        ring: 'ring-[#E2E8F0]',
        label: 'Screen',
      };
  }
}

function getInitials(name: string): string {
  return (name || 'U')
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() || '')
    .join('');
}

export function AuditLogPage() {
  const { user } = useAuth();
  const [logs, setLogs] = useState<AuditLogRow[]>([]);
  const [users, setUsers] = useState<AuditUserOption[]>([]);
  const [total, setTotal] = useState(0);
  const [categoryCounts, setCategoryCounts] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [viewMode, setViewMode] = useState<'timeline' | 'table'>('timeline');
  const [category, setCategory] = useState<string>('all');
  const [actorId, setActorId] = useState('');
  const [search, setSearch] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [page, setPage] = useState(1);
  const pageSize = 50;

  const fetchLogs = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const qs = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
      if (category !== 'all') qs.set('category', category);
      if (actorId) qs.set('actorId', actorId);
      if (search.trim()) qs.set('search', search.trim());
      if (from) qs.set('from', from);
      if (to) qs.set('to', to);

      const res = await apiFetch<{
        success: boolean;
        total: number;
        logs: AuditLogRow[];
        users: AuditUserOption[];
        categoryCounts: Record<string, number>;
      }>(`/audit-logs?${qs.toString()}`);

      setLogs(res.logs || []);
      setUsers(res.users || []);
      setTotal(res.total || 0);
      setCategoryCounts(res.categoryCounts || {});
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load audit log.');
    } finally {
      setLoading(false);
    }
  }, [actorId, category, from, page, search, to]);

  useEffect(() => {
    void fetchLogs();
  }, [fetchLogs]);

  async function handleExportCsv() {
    const token = getStoredToken();
    const res = await fetch('/api/audit-logs/export', {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) return;
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `aph_audit_log_${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  if (user?.role !== 'Super Admin') {
    return (
      <div className="ops-card p-8 text-center">
        <ShieldCheck className="w-10 h-10 mx-auto text-[#B43838] mb-3" />
        <h1 className="text-lg font-semibold text-[#18251F]">Super Admin Access Only</h1>
        <p className="mt-1 text-sm text-[#56645C]">Only Super Admin can view end-to-end user audit logs.</p>
      </div>
    );
  }

  const allEventsCount = Object.values(categoryCounts).reduce((a, b) => a + b, 0);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const hasFilters = Boolean(actorId || search.trim() || from || to || category !== 'all');

  const kpiCards = [
    { label: 'Total Events', value: allEventsCount, icon: Activity, color: '#074742', tint: '#E2F0ED' },
    { label: 'Logins & Sessions', value: categoryCounts.auth || 0, icon: LogIn, color: '#2563EB', tint: '#EFF6FF' },
    { label: 'Campaign Actions', value: categoryCounts.campaign || 0, icon: Megaphone, color: '#0D9488', tint: '#E2F5F2' },
    { label: 'Chatbot Questions', value: categoryCounts.chatbot || 0, icon: MessageSquare, color: '#6D28D9', tint: '#F5F0FF' },
  ];

  return (
    <div className="space-y-5">
      {/* Header Banner */}
      <header className="flex flex-wrap items-center justify-between gap-4 rounded-2xl bg-gradient-to-r from-[#094D47] via-[#063834] to-[#02211F] px-6 py-5 text-white shadow-md">
        <div className="flex items-center gap-3.5">
          <div className="w-11 h-11 rounded-xl bg-white/15 border border-white/25 flex items-center justify-center shrink-0">
            <ShieldCheck className="w-6 h-6 text-[#5EEAD4]" />
          </div>
          <div>
            <h1 className="text-[20px] font-semibold tracking-tight text-white">Super Admin Audit Log</h1>
            <p className="text-[13px] text-teal-100/85">
              End-to-end activity trail: logins, screen visits, campaign edits, and AI chatbot questions.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-xl bg-white/10 p-1 border border-white/15">
            <button
              type="button"
              onClick={() => setViewMode('timeline')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12.5px] font-medium transition ${
                viewMode === 'timeline' ? 'bg-white text-[#074742] shadow-xs' : 'text-teal-100 hover:text-white'
              }`}
            >
              <LayoutList className="w-3.5 h-3.5" />
              Timeline
            </button>
            <button
              type="button"
              onClick={() => setViewMode('table')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12.5px] font-medium transition ${
                viewMode === 'table' ? 'bg-white text-[#074742] shadow-xs' : 'text-teal-100 hover:text-white'
              }`}
            >
              <Table2 className="w-3.5 h-3.5" />
              Table
            </button>
          </div>
          <button
            type="button"
            onClick={() => void fetchLogs()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-white/12 border border-white/20 px-3.5 py-2 text-[12.5px] font-medium text-white hover:bg-white/20"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          <button
            type="button"
            onClick={() => void handleExportCsv()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[#14B8A6] px-3.5 py-2 text-[12.5px] font-semibold text-[#042F2E] hover:bg-[#2DD4BF]"
          >
            <Download className="w-3.5 h-3.5" />
            Export CSV
          </button>
        </div>
      </header>

      {/* KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
        {kpiCards.map((k) => {
          const Icon = k.icon;
          return (
            <div key={k.label} className="ops-card p-4 flex items-center gap-3.5">
              <div
                className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0"
                style={{ backgroundColor: k.tint, color: k.color }}
              >
                <Icon className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <div className="text-[12px] font-medium text-[#56645C] truncate">{k.label}</div>
                <div className="text-[22px] font-bold tabular-nums leading-tight" style={{ color: k.color }}>
                  {k.value}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* Category Pills */}
      <div className="flex flex-wrap gap-2">
        {CATEGORY_TABS.map((t) => {
          const Icon = t.icon;
          const active = category === t.key;
          const count = t.key === 'all' ? allEventsCount : categoryCounts[t.key] || 0;
          return (
            <button
              key={t.key}
              type="button"
              onClick={() => {
                setCategory(t.key);
                setPage(1);
              }}
              className={`inline-flex items-center gap-2 rounded-full px-3.5 py-1.5 text-[12.5px] font-medium border transition ${
                active
                  ? 'bg-[#074742] text-white border-[#074742] shadow-xs'
                  : 'bg-white text-[#334155] border-[#DCE3DD] hover:bg-[#F4F9F7]'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{t.label}</span>
              <span
                className={`rounded-full px-1.5 py-0.5 text-[11px] tabular-nums ${
                  active ? 'bg-white/20 text-white' : 'bg-[#EEF4F2] text-[#074742]'
                }`}
              >
                {count}
              </span>
            </button>
          );
        })}
      </div>

      {/* Search & Filters */}
      <div className="ops-card p-3.5 flex flex-wrap items-center gap-3">
        <div className="relative w-full sm:w-auto flex-1 sm:min-w-[220px]">
          <Search className="w-4 h-4 text-[#56645C] absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
            placeholder="Search questions, campaigns, screens, or actions…"
            className="field w-full pl-9 pr-8 py-2 text-[13.5px]"
          />
          {search && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => {
                setSearch('');
                setPage(1);
              }}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#56645C] hover:text-[#18251F]"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
        <select
          aria-label="Filter by user"
          value={actorId}
          onChange={(e) => {
            setActorId(e.target.value);
            setPage(1);
          }}
          className="field w-full sm:w-auto px-3 py-2 text-[13.5px] sm:min-w-[180px]"
        >
          <option value="">All Users / Logins</option>
          {users.map((u) => (
            <option key={u.userId} value={u.userId}>
              {u.name} ({u.role})
            </option>
          ))}
        </select>
        <input
          type="date"
          aria-label="From date"
          value={from}
          onChange={(e) => {
            setFrom(e.target.value);
            setPage(1);
          }}
          className="field w-full sm:w-auto px-3 py-2 text-[13.5px]"
        />
        <input
          type="date"
          aria-label="To date"
          value={to}
          onChange={(e) => {
            setTo(e.target.value);
            setPage(1);
          }}
          className="field w-full sm:w-auto px-3 py-2 text-[13.5px]"
        />
        {hasFilters && (
          <button
            type="button"
            onClick={() => {
              setCategory('all');
              setActorId('');
              setSearch('');
              setFrom('');
              setTo('');
              setPage(1);
            }}
            className="btn-secondary h-9 px-3 text-[12.5px]"
          >
            Reset
          </button>
        )}
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-sm text-[#991B1B]">
          {error}
        </div>
      )}

      {/* Content: Timeline or Table */}
      {viewMode === 'timeline' ? (
        <div className="ops-card p-5 space-y-4">
          {!loading && logs.length === 0 && (
            <div className="py-10 text-center text-sm text-[#56645C]">No audit records match the selected filters.</div>
          )}
          <div className="relative pl-6 space-y-4 before:absolute before:left-[11px] before:top-2 before:bottom-2 before:w-[2px] before:bg-[#DCE7E2]">
            {logs.map((row) => {
              const st = getCategoryStyle(row.category);
              return (
                <div key={row._id} className="relative group">
                  <span
                    aria-hidden="true"
                    className={`absolute -left-[21px] top-3.5 w-3 h-3 rounded-full ${st.dot} ring-4 ${st.ring}`}
                  />
                  <div className="rounded-xl border border-[#DCE7E2] bg-[#FAFDFC] px-4 py-3 transition hover:border-[#A6CBC4] hover:bg-white">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div className="w-7 h-7 rounded-full bg-[#074742] text-white text-[11px] font-semibold flex items-center justify-center shrink-0">
                          {getInitials(row.actorName)}
                        </div>
                        <span className="font-semibold text-[13.5px] text-[#18251F] truncate">{row.actorName}</span>
                        <span className="rounded-md bg-[#EEF4F2] px-2 py-0.5 text-[11px] font-medium text-[#074742]">
                          {row.actorRole}
                        </span>
                        <span className={`inline-flex rounded-full border px-2 py-0.5 text-[10.5px] font-semibold uppercase ${st.badge}`}>
                          {st.label}
                        </span>
                        <span className="font-mono text-[11.5px] text-[#56645C]">{row.action}</span>
                      </div>
                      <span className="text-[12px] text-[#56645C] tabular-nums">{row.timestampIst}</span>
                    </div>
                    <p className="mt-2 text-[13.5px] text-[#0F2321] leading-relaxed break-words">{row.details}</p>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="ops-card overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[13px]">
              <thead className="bg-[#EEF4F2] text-[#074742] font-semibold border-b border-[#DCE3DD]">
                <tr>
                  <th className="px-4 py-3 whitespace-nowrap">Time (IST)</th>
                  <th className="px-4 py-3 whitespace-nowrap">User & Role</th>
                  <th className="px-4 py-3 whitespace-nowrap">Category</th>
                  <th className="px-4 py-3 whitespace-nowrap">Action</th>
                  <th className="px-4 py-3">Details / Changes / Question</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#EEF3F1]">
                {!loading && logs.length === 0 && (
                  <tr>
                    <td colSpan={5} className="px-4 py-8 text-center text-[#56645C]">
                      No audit records match the selected filters.
                    </td>
                  </tr>
                )}
                {logs.map((row) => {
                  const st = getCategoryStyle(row.category);
                  return (
                    <tr key={row._id} className="hover:bg-[#F7FAF9]">
                      <td className="px-4 py-3 whitespace-nowrap text-[#56645C] tabular-nums">{row.timestampIst}</td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="font-medium text-[#18251F]">{row.actorName}</div>
                        <div className="text-[11.5px] text-[#56645C]">{row.actorRole}</div>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <span className={`inline-flex rounded-full border px-2.5 py-0.5 text-[11px] font-semibold uppercase ${st.badge}`}>
                          {st.label}
                        </span>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap font-mono text-[12px] text-[#0F2321]">{row.action}</td>
                      <td className="px-4 py-3 text-[#18251F] max-w-[520px] break-words">{row.details}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Pagination */}
      <div className="ops-card px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-[12.5px] text-[#56645C]">
        <span>
          Page {page} of {totalPages} · {total} matching events
        </span>
        <div className="flex gap-2">
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            className="btn-secondary h-8 px-3 text-[12px] disabled:opacity-40"
          >
            Previous
          </button>
          <button
            type="button"
            disabled={page >= totalPages}
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            className="btn-secondary h-8 px-3 text-[12px] disabled:opacity-40"
          >
            Next
          </button>
        </div>
      </div>
    </div>
  );
}
