import { useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import {
  Activity,
  BarChart3,
  LayoutDashboard,
  LogOut,
  Megaphone,
  Menu,
  Radio,
  Settings,
  ShieldCheck,
  Users,
  X,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { ReportChat } from './ReportChat';

const NAV_ITEMS = [
  { label: 'Dashboard', to: '/dashboard', icon: LayoutDashboard },
  { label: 'Campaigns', to: '/campaigns', icon: Megaphone },
  { label: 'Live Monitor', to: '/live', icon: Radio },
  { label: 'Employee Directory', to: '/employees', icon: Users },
  { label: 'Reports', to: '/reports', icon: BarChart3 },
  { label: 'Settings', to: '/settings', icon: Settings },
] as const;

export function BrandMark({ variant = 'surface' }: { variant?: 'surface' | 'sidebar' }) {
  const onDark = variant === 'sidebar';
  return (
    <div className="flex items-center gap-2.5 min-w-0">
      <div
        className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 shadow-md ${
          onDark
            ? 'bg-white/15 border border-white/25 text-white backdrop-blur-xs'
            : 'bg-gradient-to-br from-[#0B554F] via-[#063834] to-[#02211F] text-white'
        }`}
      >
        <Activity className="w-4.5 h-4.5" aria-hidden="true" />
      </div>
      <div className="min-w-0">
        <div
          className={`text-[14.5px] font-semibold leading-tight truncate ${
            onDark ? 'text-white' : 'text-[#0F2321]'
          }`}
        >
          APH Connect
        </div>
        <div
          className={`text-[11px] leading-tight truncate ${
            onDark ? 'text-teal-100/80' : 'text-[#445C59]'
          }`}
        >
          Every Employee. Connected.
        </div>
      </div>
    </div>
  );
}

export function Layout() {
  const { user, runtime, logout } = useAuth();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const location = useLocation();
  const visibleNavItems =
    user?.role === 'Super Admin'
      ? [...NAV_ITEMS, { label: 'Audit Log', to: '/auditlog', icon: ShieldCheck } as const]
      : NAV_ITEMS;

  useEffect(() => {
    setDrawerOpen(false);
  }, [location.pathname]);

  const initials = (user?.name || 'Admin')
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() || '')
    .join('');

  return (
    <div className="min-h-dvh bg-[#EEF4F2] text-[#0F2321] flex flex-col lg:flex-row">
      {/* Mobile / <1024px Dark Teal Gradient Header */}
      <header className="lg:hidden flex items-center justify-between h-14 px-4 bg-gradient-to-r from-[#094D47] via-[#063834] to-[#02211F] text-white border-b border-white/15 shadow-md sticky top-0 z-30">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            aria-label="Open navigation menu"
            className="inline-flex items-center justify-center w-9 h-9 rounded-xl bg-white/12 border border-white/20 text-white hover:bg-white/20 focus-visible:outline-white"
          >
            <Menu className="w-[18px] h-[18px]" />
          </button>
          <span className="font-semibold text-[15px] tracking-tight text-white">
            MAPIMS Campaigns
          </span>
        </div>
        {runtime?.demoMode && (
          <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-white bg-white/15 border border-white/20 px-2.5 py-1 rounded-full shadow-xs">
            <span className="w-1.5 h-1.5 rounded-full bg-[#5EEAD4]" />
            Demo
          </span>
        )}
      </header>

      {/* Mobile slide-over teal gradient navigation drawer (<1024px) */}
      {drawerOpen && (
        <div className="lg:hidden fixed inset-0 z-50 flex">
          <div
            className="fixed inset-0 bg-[#062926]/50 backdrop-blur-[2px]"
            onClick={() => setDrawerOpen(false)}
            aria-hidden="true"
          />
          <aside className="relative w-[264px] max-w-[82vw] bg-gradient-to-b from-[#094D47] via-[#063834] to-[#02211F] text-white h-full rounded-r-2xl border-r border-white/15 shadow-2xl flex flex-col z-10 anim-rise overflow-hidden">
            <div className="flex items-center justify-between px-4 h-16 border-b border-white/15">
              <BrandMark variant="sidebar" />
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                aria-label="Close navigation menu"
                className="w-8 h-8 flex items-center justify-center rounded-xl text-teal-100 hover:bg-white/15 hover:text-white focus-visible:outline-white"
              >
                <X className="w-[18px] h-[18px]" />
              </button>
            </div>
            <nav aria-label="Main navigation" className="p-3 space-y-1.5 flex-1">
              {visibleNavItems.map((item) => {
                const Icon = item.icon;
                const isCampaignChild =
                  item.to === '/campaigns' && location.pathname.startsWith('/campaigns');
                return (
                  <NavLink
                    key={item.to}
                    to={item.to}
                    className={({ isActive }) => {
                      const active = isActive || isCampaignChild;
                      return `flex items-center gap-3 h-[44px] px-3.5 rounded-xl text-[14px] font-medium transition-all focus-visible:outline-white ${
                        active
                          ? 'bg-gradient-to-r from-white/18 to-white/10 text-white shadow-md ring-1 ring-[#5EEAD4]/35'
                          : 'text-teal-50/85 hover:bg-white/10 hover:text-white'
                      }`;
                    }}
                  >
                    <Icon className="w-[18px] h-[18px] shrink-0" aria-hidden="true" />
                    <span>{item.label}</span>
                  </NavLink>
                );
              })}
            </nav>
            <div className="p-4 border-t border-white/15 bg-black/15 space-y-3">
              {user && (
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[13px] font-semibold text-white truncate">{user.name}</div>
                    <div className="text-[12px] text-teal-100/80 truncate">{user.role}</div>
                  </div>
                  <button
                    type="button"
                    onClick={logout}
                    aria-label="Sign out"
                    className="w-8 h-8 rounded-xl flex items-center justify-center text-teal-100 hover:bg-white/15 hover:text-white focus-visible:outline-white"
                  >
                    <LogOut className="w-4 h-4" />
                  </button>
                </div>
              )}
              {runtime && (
                <div className="text-[11px] text-teal-100/75">
                  {runtime.demoMode ? 'Local demo mode' : 'Live WhatsApp Cloud'} · {runtime.timezone}
                </div>
              )}
            </div>
          </aside>
        </div>
      )}

      {/* Tablet (1024–1279px: 72px icon rail) & Desktop (>=1280px: 224px sidebar) */}
      <aside
        aria-label="Primary sidebar"
        className="hidden lg:flex lg:flex-col lg:w-[72px] xl:w-[224px] shrink-0 bg-gradient-to-b from-[#094D47] via-[#063834] to-[#02211F] text-white border-r border-[#042A27] shadow-xl sticky top-0 h-screen"
      >
        <div className="h-16 px-4 xl:px-5 flex items-center justify-center xl:justify-start border-b border-white/15">
          <div className="xl:hidden w-9 h-9 rounded-xl bg-white/15 border border-white/25 text-white flex items-center justify-center shadow-md">
            <Activity className="w-4.5 h-4.5" aria-hidden="true" />
          </div>
          <div className="hidden xl:block">
            <BrandMark variant="sidebar" />
          </div>
        </div>

        <nav aria-label="Main navigation" className="p-2.5 xl:p-3 space-y-1.5 flex-1">
          {visibleNavItems.map((item) => {
            const Icon = item.icon;
            const isCampaignChild =
              item.to === '/campaigns' && location.pathname.startsWith('/campaigns');
            return (
              <NavLink
                key={item.to}
                to={item.to}
                aria-label={item.label}
                title={item.label}
                className={({ isActive }) => {
                  const active = isActive || isCampaignChild;
                  return `group relative flex items-center justify-center xl:justify-start gap-3 h-[44px] px-2 xl:px-3.5 rounded-xl text-[14px] font-medium transition-all focus-visible:outline-white ${
                    active
                      ? 'bg-gradient-to-r from-white/18 to-white/10 text-white shadow-md ring-1 ring-[#5EEAD4]/35'
                      : 'text-teal-50/85 hover:bg-white/10 hover:text-white'
                  }`;
                }}
              >
                {({ isActive }) => {
                  const active = isActive || isCampaignChild;
                  return (
                    <>
                      {active && (
                        <span
                          aria-hidden="true"
                          className="hidden xl:block absolute left-0 top-2 bottom-2 w-[3.5px] rounded-r-full bg-[#5EEAD4] shadow-[0_0_8px_rgba(94,234,212,0.75)]"
                        />
                      )}
                      <Icon className="w-[18px] h-[18px] shrink-0" aria-hidden="true" />
                      <span className="hidden xl:inline truncate">{item.label}</span>
                      <span className="sr-only xl:hidden">{item.label}</span>
                    </>
                  );
                }}
              </NavLink>
            );
          })}
        </nav>

        <div className="p-2.5 xl:p-4 border-t border-white/15 bg-black/15 space-y-2.5">
          {runtime && (
            <div className="hidden xl:flex items-center justify-between text-[12px] px-3 py-1.5 rounded-xl bg-white/10 border border-white/15 shadow-sm">
              <span className="inline-flex items-center gap-1.5 font-medium text-white">
                <span
                  className={`w-2 h-2 rounded-full ${
                    runtime.demoMode ? 'bg-[#5EEAD4]' : 'bg-[#60A5FA]'
                  }`}
                />
                {runtime.demoMode ? 'Demo mode' : 'WhatsApp Live'}
              </span>
              <span className="text-teal-100/80 tabular-nums">IST</span>
            </div>
          )}

          {user && (
            <div className="flex items-center justify-center xl:justify-between gap-2 pt-0.5">
              <div className="flex items-center gap-2.5 min-w-0">
                <div
                  title={`${user.name} (${user.role})`}
                  className="w-8 h-8 rounded-full bg-white/20 text-white border border-white/30 flex items-center justify-center text-[12px] font-semibold shrink-0 shadow-sm"
                >
                  {initials}
                </div>
                <div className="hidden xl:block min-w-0">
                  <div className="text-[13px] font-medium text-white truncate">
                    {user.name}
                  </div>
                  <div className="text-[11px] text-teal-100/80 truncate">{user.role}</div>
                </div>
              </div>
              <button
                type="button"
                onClick={logout}
                title="Sign out"
                aria-label="Sign out"
                className="hidden xl:inline-flex w-8 h-8 rounded-xl items-center justify-center text-teal-100 hover:bg-white/15 hover:text-white shrink-0 focus-visible:outline-white"
              >
                <LogOut className="w-4 h-4" />
              </button>
            </div>
          )}
        </div>
      </aside>

      {/* Main Content */}
      <main id="main" className="flex-1 min-w-0">
        <div className="p-4 md:p-5 xl:p-8 max-w-[1320px] mx-auto">
          <Outlet />
        </div>
      </main>
      {!location.pathname.startsWith('/campaigns/new') &&
        !location.pathname.startsWith('/campaigns/draft') && <ReportChat />}
    </div>
  );
}
