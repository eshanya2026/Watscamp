import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { apiFetch } from '../api/client';
import { useAuth } from './AuthContext';

export interface ActivityEntry {
  timestampIst: string;
  page: string;
  actionType: string;
  summary: string;
  metadata?: Record<string, unknown>;
}

interface ActivityContextValue {
  currentPage: string;
  pageTitle: string;
  pageState: Record<string, unknown>;
  recentActivities: ActivityEntry[];
  trackAction: (actionType: string, summary: string, metadata?: Record<string, unknown>) => void;
  updatePageState: (partial: Record<string, unknown>) => void;
  getUserContextPayload: () => {
    currentPage: string;
    pageTitle: string;
    pageState: Record<string, unknown>;
    recentActivities: ActivityEntry[];
  };
}

const ActivityContext = createContext<ActivityContextValue | null>(null);
const STORAGE_KEY = 'aph_connect_recent_activities_v1';

function resolvePageTitle(pathname: string): string {
  if (pathname.startsWith('/dashboard')) return 'Dashboard';
  if (pathname.startsWith('/campaigns/new')) return 'Create Campaign';
  if (pathname.startsWith('/campaigns/draft/')) return 'Campaign Draft Workspace';
  if (pathname.startsWith('/campaigns')) return 'Campaigns';
  if (pathname.startsWith('/live')) return 'Live Monitor';
  if (pathname.startsWith('/employees')) return 'Employee Directory';
  if (pathname.startsWith('/reports')) return 'Reports';
  if (pathname.startsWith('/auditlog')) return 'Audit Log';
  if (pathname.startsWith('/settings')) return 'Settings';
  return 'APH Connect';
}

function nowIstString(): string {
  return new Date().toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour12: true,
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function ActivityProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const location = useLocation();
  const [pageState, setPageState] = useState<Record<string, unknown>>({});
  const [recentActivities, setRecentActivities] = useState<ActivityEntry[]>(() => {
    try {
      const raw = sessionStorage.getItem(STORAGE_KEY);
      return raw ? (JSON.parse(raw) as ActivityEntry[]) : [];
    } catch {
      return [];
    }
  });

  const lastVisitedRef = useRef<string>('');
  const isHiddenRef = useRef<boolean>(typeof document !== 'undefined' && document.visibilityState === 'hidden');
  const screenEnterRef = useRef<{ page: string; pageTitle: string; enteredAt: number }>({
    page: location.pathname,
    pageTitle: resolvePageTitle(location.pathname),
    enteredAt: Date.now(),
  });
  const pageTitle = resolvePageTitle(location.pathname);
  const currentPage = `${location.pathname}${location.search}`;

  const flushScreenTime = useCallback(
    (force = false) => {
      if (!user) return;
      if (!force && isHiddenRef.current) return;
      const now = Date.now();
      const elapsedSec = Math.round((now - screenEnterRef.current.enteredAt) / 1000);
      if (elapsedSec < 2) return;
      const prev = screenEnterRef.current;
      screenEnterRef.current = { ...prev, enteredAt: now };
      apiFetch('/activity/track', {
        method: 'POST',
        keepalive: true,
        body: JSON.stringify({
          page: prev.page,
          actionType: 'screen_time',
          summary: `Spent ${elapsedSec}s on ${prev.pageTitle}`,
          durationSeconds: elapsedSec,
          metadata: { screenTitle: prev.pageTitle },
        }),
      }).catch(() => {});
    },
    [user]
  );

  const trackAction = useCallback(
    (actionType: string, summary: string, metadata?: Record<string, unknown>) => {
      const entry: ActivityEntry = {
        timestampIst: nowIstString(),
        page: location.pathname,
        actionType,
        summary,
        metadata,
      };

      setRecentActivities((prev) => {
        const next = [entry, ...prev].slice(0, 25);
        try {
          sessionStorage.setItem(STORAGE_KEY, JSON.stringify(next));
        } catch {
          // ignore storage quota
        }
        return next;
      });

      if (user) {
        apiFetch('/activity/track', {
          method: 'POST',
          body: JSON.stringify({
            page: location.pathname,
            actionType,
            summary,
            durationSeconds: typeof metadata?.durationSeconds === 'number' ? metadata.durationSeconds : undefined,
            metadata,
          }),
        }).catch(() => {});
      }
    },
    [location.pathname, user]
  );

  const updatePageState = useCallback((partial: Record<string, unknown>) => {
    setPageState((prev) => {
      const next = { ...prev, ...partial };
      return next;
    });
  }, []);

  useEffect(() => {
    if (!user) return;
    if (lastVisitedRef.current === currentPage) return;

    if (lastVisitedRef.current) {
      flushScreenTime(true);
    }
    screenEnterRef.current = {
      page: location.pathname,
      pageTitle,
      enteredAt: Date.now(),
    };
    lastVisitedRef.current = currentPage;

    // Reset page-specific state when switching main route, keeping pathname info
    setPageState({ pathname: location.pathname, search: location.search });
    trackAction('visit_page', `Visited ${pageTitle}`, {
      pathname: location.pathname,
      search: location.search,
    });
  }, [currentPage, flushScreenTime, location.pathname, location.search, pageTitle, trackAction, user]);

  useEffect(() => {
    if (!user) return;
    const timer = setInterval(() => flushScreenTime(false), 30000);
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        flushScreenTime(true);
        isHiddenRef.current = true;
      } else {
        isHiddenRef.current = false;
        screenEnterRef.current.enteredAt = Date.now();
      }
    };
    const onPageHide = () => flushScreenTime(true);
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(timer);
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [flushScreenTime, user]);

  const getUserContextPayload = useCallback(
    () => ({
      currentPage: location.pathname,
      pageTitle,
      pageState,
      recentActivities,
    }),
    [location.pathname, pageTitle, pageState, recentActivities]
  );

  const value = useMemo(
    () => ({
      currentPage: location.pathname,
      pageTitle,
      pageState,
      recentActivities,
      trackAction,
      updatePageState,
      getUserContextPayload,
    }),
    [location.pathname, pageTitle, pageState, recentActivities, trackAction, updatePageState, getUserContextPayload]
  );

  return <ActivityContext.Provider value={value}>{children}</ActivityContext.Provider>;
}

export function useActivity() {
  const ctx = useContext(ActivityContext);
  if (!ctx) {
    return {
      currentPage: '/',
      pageTitle: 'APH Connect',
      pageState: {} as Record<string, unknown>,
      recentActivities: [] as ActivityEntry[],
      trackAction: () => {},
      updatePageState: () => {},
      getUserContextPayload: () => ({
        currentPage: '/',
        pageTitle: 'APH Connect',
        pageState: {} as Record<string, unknown>,
        recentActivities: [] as ActivityEntry[],
      }),
    };
  }
  return ctx;
}
